import express from 'express'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { z } from 'zod'
import { Queue, type Reply } from './store.ts'
import { sign, verify, type Key } from './signature.ts'
import { modes, type Mode } from '../src/model.ts'

const payload = z
  .object({
    id: z.string().regex(/^evt_[a-z0-9_-]{3,48}$/),
    type: z.enum(['invoice.paid', 'invoice.voided', 'account.created']),
    data: z.record(z.string(), z.unknown()),
  })
  .strict()
const raw = express.raw({ type: 'application/json', limit: '32kb', inflate: false })
function decode(body: Buffer) {
  try {
    return payload.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)))
  } catch {
    return null
  }
}
function classify(response: Response): Reply {
  const code = response.status
  if (code === 200) return { kind: 'accepted', outcome: '200 · Already applied' }
  if (code === 201) return { kind: 'accepted', outcome: '201 · Committed' }
  if (response.ok) return { kind: 'accepted', outcome: 'HTTP ' + code }
  // Our receiver uses 422 exclusively for a deterministic contract mismatch.
  // Retrying the same bytes cannot help until the receiver changes.
  if (code === 422) return { kind: 'rejected', outcome: '422 · Invoice rejected' }
  return {
    kind: 'retry',
    outcome: code === 429 ? '429 · Rate limited' : 'HTTP ' + code,
    retryAfter: code === 429 || code === 503 ? response.headers.get('retry-after') : null,
  }
}

export async function createRelay(path: string, secret: Key = randomBytes(32)) {
  const queue = new Queue(path)
  const outgoing = randomBytes(32)
  let mode: Mode = 'online'
  const sink = express()
  sink.post('/consume', raw, (req, res) => {
    if (mode === 'offline') return req.socket.destroy()
    if (!Buffer.isBuffer(req.body) || !verify(outgoing, req.body, req.headers))
      return res.sendStatus(401)
    const data = decode(req.body)
    if (!data || data.id !== req.get('idempotency-key')) return res.sendStatus(400)
    if (mode === 'rate_limit') return res.set('Retry-After', '6').sendStatus(429)
    if (mode === 'reject_invoices' && data.type.startsWith('invoice.')) return res.sendStatus(422)
    const applied = queue.apply(data.id)
    if (mode === 'lose_ack') return req.socket.destroy()
    res.status(applied ? 201 : 200).json({ applied })
  })
  const receiver = sink.listen(0, '127.0.0.1')
  await once(receiver, 'listening')
  const address = receiver.address()
  if (!address || typeof address === 'string') throw Error('No local HTTP port')
  const target = 'http://127.0.0.1:' + address.port + '/consume'

  async function work(now?: number) {
    const lease = queue.claim(now)
    if (!lease) return false
    const body = Buffer.from(lease.body)
    let reply: Reply
    try {
      const result = await fetch(target, {
        method: 'POST',
        headers: {
          ...sign(outgoing, body),
          'idempotency-key': lease.id,
          'content-type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(2000),
      })
      await result.arrayBuffer()
      reply = classify(result)
    } catch (error) {
      reply = {
        kind: 'retry',
        outcome:
          error instanceof Error && error.name === 'TimeoutError' ? 'Timeout' : 'Connection lost',
      }
    }
    queue.complete(lease, reply, now)
    return true
  }
  const app = express()
  function ingest(raw: Buffer, headers: Record<string, string | string[] | undefined>) {
    if (!Buffer.isBuffer(raw) || !verify(secret, raw, headers))
      return { code: 401, result: 'invalid signature' }
    const event = decode(raw)
    if (!event) return { code: 422, result: 'invalid payload' }
    const result = queue.accept(event.id, event.type, raw.toString())
    return { id: event.id, code: { queued: 202, duplicate: 200, conflict: 409 }[result], result }
  }
  app.post('/hooks', raw, (req, res) => {
    const result = ingest(req.body, req.headers)
    res.status(result.code).json(result)
  })
  app.get('/api/state', (_req, res) =>
    res
      .set('cache-control', 'no-store')
      .json({ mode, now: Date.now(), resumeAt: queue.resumeAt(), jobs: queue.list() }),
  )
  app.use('/api', express.json({ limit: '4kb' }))
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) return res.sendStatus(415)
    next()
  })
  app.post('/api/mode', (req, res) => {
    const setting = z.enum(modes).safeParse(req.body?.mode)
    if (!setting.success) return res.sendStatus(400)
    mode = setting.data
    res.sendStatus(204)
  })
  const sample = (type: string) => {
    const id = 'evt_' + randomBytes(6).toString('hex')
    const data =
      type === 'account.created'
        ? { account: 'acct_041', plan: 'studio' }
        : { invoice: 'inv_' + id.slice(-5), amount_cents: 6800, currency: 'USD' }
    const body = Buffer.from(JSON.stringify({ id, type, data }))
    return ingest(body, sign(secret, body))
  }
  app.post('/api/send', (req, res) => {
    const type = payload.shape.type.safeParse(req.body?.type)
    if (!type.success) return res.sendStatus(400)
    res.status(202).json(sample(type.data))
  })
  app.post('/api/jobs/:id/duplicate', (req, res) => {
    const row = queue.list().find((j) => j.id === req.params.id)
    if (!row) return res.sendStatus(404)
    const body = Buffer.from(row.body)
    res.json(ingest(body, sign(secret, body)))
  })
  app.post('/api/jobs/:id/replay', (req, res) => {
    const run = z.number().int().positive().safeParse(req.body?.run)
    if (!run.success) return res.sendStatus(400)
    res.sendStatus(queue.replay(req.params.id, run.data) ? 202 : 409)
  })
  app.use(express.static('dist'))
  return {
    app,
    queue,
    sample,
    work,
    close: async () => {
      receiver.close()
      await once(receiver, 'close')
      queue.close()
    },
  }
}
