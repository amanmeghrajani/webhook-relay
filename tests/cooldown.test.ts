import test from 'node:test'
import assert from 'node:assert/strict'
import { retryAfterMs } from '../server/retry.ts'
import { Queue } from '../server/store.ts'

test('a completion at the lease deadline cannot install a cooldown before the next sweep', (t) => {
  const q = new Queue(':memory:')
  t.after(() => q.close())
  q.accept('evt_expired', 'invoice.paid', '{}', 1)
  q.accept('evt_other', 'invoice.paid', '{}', 2)
  const stale = q.claim(10)!
  assert.equal(
    q.complete(stale, { kind: 'retry', outcome: 'HTTP 429', retryAfter: '600' }, 5010),
    false,
  )
  assert.equal(q.resumeAt(), 0)
  const [attempt] = q.list().find((j) => j.id === stale.id)!.attempts
  assert.equal(attempt.outcome, 'Lease expired')
  assert.equal(attempt.wait, 1000)
  assert.equal(q.claim(5010)?.id, 'evt_other')
  assert.equal(q.claim(6010)?.step, 2)
})

test('a valid response just before the deadline commits, a late success cannot claim credit', (t) => {
  const q = new Queue(':memory:')
  t.after(() => q.close())
  q.accept('evt_first', 'invoice.paid', '{}', 1)
  q.accept('evt_second', 'invoice.paid', '{}', 2)
  const early = q.claim(5)!
  const late = q.claim(6)!
  assert(q.complete(early, { kind: 'accepted', outcome: '201 · Committed' }, 5004))
  assert(!q.complete(late, { kind: 'accepted', outcome: '201 · Committed' }, 5500))
  const [second, first] = q.list()
  assert.equal(first.state, 'sent')
  assert.equal(second.state, 'retry')
  assert.equal(second.attempts[0].outcome, 'Lease expired')
})

test('Retry-After accepts delay seconds or canonical HTTP dates and bounds the pause', () => {
  const now = Date.UTC(2026, 4, 12, 12, 30, 0, 200)
  const date = new Date(now + 6000).toUTCString()
  assert.equal(retryAfterMs(' 6 ', now), 6000)
  assert.equal(retryAfterMs(date, now), 5800)
  assert.equal(retryAfterMs('9'.repeat(500), now), 86_400_000)
  for (const value of [
    null,
    '',
    '0',
    '-2',
    '3.5',
    '2e3',
    'Thu, 32 Dec 2026 12:00:00 GMT',
    'soon',
    new Date(now - 1).toUTCString(),
  ]) {
    assert.equal(retryAfterMs(value, now), 0)
  }
})

test('a shorter or stale response cannot release or extend an existing cooldown', (t) => {
  const q = new Queue(':memory:')
  t.after(() => q.close())
  q.accept('evt_first', 'invoice.paid', '{}', 0)
  q.accept('evt_second', 'invoice.paid', '{}', 0)
  const first = q.claim(1)!
  const second = q.claim(2)!
  assert(q.complete(first, { kind: 'retry', outcome: 'HTTP 503', retryAfter: '6' }, 5))
  assert(q.complete(second, { kind: 'retry', outcome: 'HTTP 503', retryAfter: '1' }, 6))
  assert(!q.complete(first, { kind: 'retry', outcome: 'late', retryAfter: '60' }, 7))
  assert.equal(q.resumeAt(), 6005)
  assert.equal(q.claim(6004), null)
  const next = q.claim(6005)!
  assert.equal(next.id, second.id)
  assert(q.complete(next, { kind: 'retry', outcome: 'HTTP 503', retryAfter: '1' }, 6005))
  assert.equal(q.list()[0].due, 8005, 'the second retry still needs two seconds of backoff')
})

test('rate limiting on the final attempt holds a manual replay without burning a try', (t) => {
  const q = new Queue(':memory:')
  t.after(() => q.close())
  q.accept('evt_dead', 'invoice.paid', '{}', 0)
  for (const now of [0, 1000, 3000, 7000]) {
    const job = q.claim(now)!
    assert(
      q.complete(
        job,
        { kind: 'retry', outcome: 'HTTP 429', retryAfter: now === 7000 ? '6' : null },
        now,
      ),
    )
  }
  assert.equal(q.list()[0].state, 'dead')
  assert.equal(q.list()[0].attempts[0].wait, 0)
  assert(q.replay('evt_dead', 1, 7001))
  assert.equal(q.claim(12999), null)
  assert.equal(q.list()[0].attempts.length, 4)
  const next = q.claim(13000)!
  assert.deepEqual([next.run, next.step], [2, 1])
})
