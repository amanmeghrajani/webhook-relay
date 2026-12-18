import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { Queue, backoff } from '../server/store.ts'
import { sign, verify } from '../server/signature.ts'
import type { Job } from '../src/model.ts'
import { createRelay } from '../server/relay.ts'

const key = randomBytes(32)
const body = Buffer.from(
  JSON.stringify({ id: 'evt_alpha', type: 'invoice.paid', data: { total: 52 } }),
)
test('HMAC covers timestamp and exact bytes with bounded skew', () => {
  const now = 1800000000000,
    headers = sign(key, body, now)
  assert(verify(key, body, headers, now + 300000))
  assert(!verify(key, body, headers, now + 301000))
  assert(!verify(key, body, headers, now - 301000))
  assert(!verify(key, Buffer.concat([body, Buffer.from(' ')]), headers, now))
  assert(!verify(key, body, { ...headers, 'x-relay-time': '1800000001' }, now))
  assert(!verify(key, body, { ...headers, 'x-relay-signature': 'v1=short' }, now))
})

test('dead-letter boundary, exact retry windows and one replay per generation', () => {
  const q = new Queue(':memory:')
  q.accept('evt_a', 'topic', '{}', 0)
  let now = 0
  for (const delay of [1000, 2000, 4000, 0]) {
    const job = q.claim(now)!
    assert(job)
    assert.equal(q.replay(job.id, 1), false)
    assert(q.complete(job, { kind: 'retry', outcome: 'No reply' }, now))
    assert.equal(q.list()[0].attempts[0].wait, delay)
    now += delay
    assert.equal(q.claim(now - 1), null)
  }
  assert.equal(backoff(20), 8000)
  assert.equal(q.claim(999999), null)
  assert.equal(q.list()[0].state, 'dead')
  assert(q.replay('evt_a', 1, now))
  assert(!q.replay('evt_a', 1, now))
  const replay = q.claim(now)!
  assert.equal(replay.run, 2)
  assert.equal(replay.step, 1)
  q.complete(replay, { kind: 'accepted', outcome: 'OK' }, now)
  assert.equal(q.list()[0].attempts.length, 5)
  q.close()
})
test('on-disk lease survives restart and fences a late worker', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'))
  try {
    const db = join(dir, 'queue.db')
    const first = new Queue(db)
    first.accept('evt_a', 'topic', '{}', 10)
    const lease = first.claim(10)!
    first.close()
    const next = new Queue(db)
    assert.equal(next.claim(5009), null)
    assert.equal(next.claim(5010), null)
    assert.equal(next.list()[0].attempts[0].outcome, 'Lease expired')
    const fresh = next.claim(6010)!
    assert(!next.complete(lease, { kind: 'accepted', outcome: 'Late reply' }, 6011))
    assert(next.complete(fresh, { kind: 'accepted', outcome: 'OK' }, 6012))
    next.close()
  } finally {
    rmSync(dir, { recursive: true })
  }
})

async function fixture(path = ':memory:', secret = key) {
  const relay = await createRelay(path, secret)
  const server = relay.app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  assert(addr && typeof addr === 'object')
  const post = async (path: string, body: Buffer | object, headers = {}) => {
    const res = await fetch('http://127.0.0.1:' + addr.port + path, {
      method: 'POST',
      body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body),
      headers: { 'content-type': 'application/json', ...headers },
    })
    await res.text()
    return res.status
  }
  return {
    relay,
    post,
    close: async () => {
      server.close()
      await relay.close()
    },
  }
}

test('a 422 invoice rejection stops immediately, other topics continue and replay stays idempotent', async (t) => {
  const { relay, post, close } = await fixture()
  t.after(close)
  assert.equal(await post('/api/mode', { mode: 'reject_invoices' }), 204)
  assert.equal(await post('/hooks', body, sign(key, body)), 202)
  const now = relay.queue.list()[0].due
  assert(await relay.work(now))
  assert.equal(await post('/hooks', body, sign(key, body)), 200)
  const [rejected] = relay.queue.list()
  assert.deepEqual([rejected.state, rejected.effects, rejected.duplicates], ['dead', 0, 1])
  assert.equal(rejected.attempts.length, 1)
  assert.equal(rejected.attempts[0].wait, 0)
  assert.equal(rejected.attempts[0].resolution, 'rejected')
  assert.equal(await relay.work(now + 60_000), false)
  assert.equal(relay.queue.resumeAt(), 0)
  relay.sample('account.created')
  assert(await relay.work())
  assert.equal(relay.queue.list()[0].state, 'sent')
  await post('/api/mode', { mode: 'online' })
  assert.equal(await post('/api/jobs/evt_alpha/replay', { run: 1 }), 202)
  assert.equal(await post('/api/jobs/evt_alpha/replay', { run: 1 }), 409)
  assert(await relay.work())
  const invoice = relay.queue.list()[1]
  assert.deepEqual([invoice.state, invoice.effects, invoice.run], ['sent', 1, 2])
  assert.deepEqual(
    invoice.attempts.map((a) => a.resolution),
    ['accepted', 'rejected'],
  )
  assert.deepEqual(invoice.attempts[1], rejected.attempts[0])
})

test('opening a legacy queue twice preserves expired, in-flight and delivered history', () => {
  const folder = mkdtempSync(join(tmpdir(), 'relay-upgrade-'))
  try {
    const file = join(folder, 'worker.db')
    const original = new Queue(file)
    original.accept('evt_expired', 'invoice.paid', '{}', 0)
    for (const now of [0, 1000, 3000, 7000]) {
      const job = original.claim(now)!
      original.complete(job, { kind: 'retry', outcome: 'Connection lost' }, now)
    }
    original.accept('evt_done', 'invoice.paid', '{}', 8000)
    const sent = original.claim(8000)!
    original.apply(sent.id)
    original.complete(sent, { kind: 'accepted', outcome: '201 · Committed' }, 8010)
    original.accept('evt_active', 'account.created', '{}', 8020)
    const pending = original.claim(8020)!
    const expected = original.list()
    assert.deepEqual(
      expected[2].attempts.map((a) => a.resolution),
      ['exhausted', 'retry', 'retry', 'retry'],
    )
    // Reproduce the preceding release's columns without importing an existing queue.
    original.db.exec('ALTER TABLE attempts DROP COLUMN resolution')
    original.close()
    const first = new Queue(file)
    assert.deepEqual(first.list(), expected)
    first.close()
    const second = new Queue(file)
    assert.deepEqual(second.list(), expected)
    assert(second.complete(pending, { kind: 'accepted', outcome: '201 · Committed' }, 8021))
    assert.equal(second.list()[0].attempts[0].resolution, 'accepted')
    second.close()
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})

test('a lost reply survives restart and the next replay preserves the original write', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-restart-'))
  const path = join(dir, 'queue.db')
  try {
    const first = await fixture(path)
    let original: Job
    try {
      assert.equal(await first.post('/api/mode', { mode: 'lose_ack' }), 204)
      assert.equal(await first.post('/hooks', body, sign(key, body)), 202)
      assert.equal(await first.post('/hooks', body, sign(key, body)), 200)
      const { relay } = first
      for (let i = 0; i < 4; i++) await relay.work(relay.queue.list()[0].due)
      original = relay.queue.list()[0]
      assert.equal(original.state, 'dead')
      assert.equal(original.effects, 1)
      assert.equal(original.duplicates, 1)
      assert.equal(original.attempts.length, 4)
    } finally {
      await first.close()
    }

    // Both HTTP endpoints restart with fresh signing keys, but the queue and ledger persist.
    const second = await fixture(path, randomBytes(32))
    try {
      const { relay, post } = second
      assert.deepEqual(relay.queue.list(), [original])
      assert.equal(await post('/api/jobs/evt_alpha/replay', { run: 1 }), 202)
      assert.equal(await post('/api/jobs/evt_alpha/replay', { run: 1 }), 409)
      const nextDay = original.received + 86_400_000
      assert(await relay.work(nextDay))
      const [job] = relay.queue.list()
      assert.equal(job.state, 'sent')
      assert.equal(job.effects, 1)
      assert.equal(job.duplicates, 1)
      assert.equal(job.received, original.received)
      assert.deepEqual(job.attempts.slice(1), original.attempts)
      assert.equal(job.attempts[0].run, 2)
      assert.equal(job.attempts[0].started, nextDay)
      assert.equal(job.attempts[0].outcome, '200 · Already applied')
    } finally {
      await second.close()
    }
  } finally {
    rmSync(dir, { recursive: true })
  }
})

test('HTTP ingress rejects unsigned or malformed events and coalesces simultaneous duplicates', async (t) => {
  const { relay, post, close } = await fixture()
  t.after(close)
  assert.equal(await post('/hooks', body), 401)
  assert.equal(await post('/hooks', body, sign(key, body, Date.now() - 360000)), 401)
  const invalid = Buffer.from('{')
  assert.equal(await post('/hooks', invalid, sign(key, invalid)), 422)
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => post('/hooks', body, sign(key, body))),
  )
  assert.equal(responses.filter((x) => x === 202).length, 1)
  assert.equal(responses.filter((x) => x === 200).length, 7)
  const changed = Buffer.from(body.toString().replace('52', '99'))
  assert.equal(await post('/hooks', changed, sign(key, changed)), 409)
  assert.equal(relay.queue.list()[0].duplicates, 7)
  assert.equal(await post('/api/jobs/evt_alpha/replay', { run: 1 }), 409)
})

test('a 429 delays both new jobs and retries after restarting the receiver', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-delay-'))
  const db = join(dir, 'queue.db')
  try {
    let until: number
    const first = await fixture(db)
    try {
      assert.equal(await first.post('/api/mode', { mode: 'rate_limit' }), 204)
      assert.equal(await first.post('/hooks', body, sign(key, body)), 202)
      const now = first.relay.queue.list()[0].received
      until = now + 6000
      assert(await first.relay.work(now))
      const [job] = first.relay.queue.list()
      assert.equal(job.attempts[0].outcome, '429 · Rate limited')
      assert.equal(job.effects, 0)
      assert.equal(job.due, until)
      assert.equal(job.attempts[0].wait, 6000)
      assert.equal(await first.post('/hooks', body, sign(key, body)), 200)
      first.relay.sample('account.created')
    } finally {
      await first.close()
    }
    const next = await fixture(db)
    try {
      const { queue, work } = next.relay
      assert.equal(queue.resumeAt(), until)
      assert.equal(await work(until - 1), false)
      const [queued, waiting] = queue.list()
      assert.equal(queued.attempts.length, 0)
      assert.equal(waiting.duplicates, 1)
      assert.equal(waiting.attempts.length, 1)
      assert(await work(until))
      assert(await work(until))
      assert.equal(await work(until), false)
      for (const job of queue.list()) {
        assert.equal(job.state, 'sent')
        assert.equal(job.attempts[0].started, until)
        assert.equal(job.effects, 1)
      }
    } finally {
      await next.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
for (const mode of ['offline', 'lose_ack']) {
  test(mode + ' through a real HTTP socket, followed by a successful replay', async (t) => {
    const { relay, post, close } = await fixture()
    t.after(close)
    await post('/api/mode', { mode })
    await post('/hooks', body, sign(key, body))
    const current = () => relay.queue.list()[0]
    for (let i = 0; i < 4; i++) await relay.work(current().due)
    assert.equal(current().state, 'dead')
    assert.equal(current().effects, mode === 'offline' ? 0 : 1)
    assert.equal(await post('/api/mode', { mode: 'online' }), 204)
    assert.equal(await post('/api/jobs/evt_alpha/replay', { run: 1 }), 202)
    await relay.work()
    assert.equal(current().state, 'sent')
    assert.equal(current().effects, 1)
    assert.match(
      current().attempts[0].outcome,
      mode === 'offline' ? /Committed/ : /Already applied/,
    )
    assert.equal(current().attempts.length, 5)
  })
}
