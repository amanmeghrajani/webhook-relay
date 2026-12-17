import test from 'node:test'
import assert from 'node:assert/strict'
import { retryAfterMs } from '../server/retry.ts'
import { Queue } from '../server/store.ts'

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
  assert(q.complete(first, 'HTTP 503', false, 5, '6'))
  assert(q.complete(second, 'HTTP 503', false, 6, '1'))
  assert(!q.complete(first, 'late', false, 7, '60'))
  assert.equal(q.resumeAt(), 6005)
  assert.equal(q.claim(6004), null)
  const next = q.claim(6005)!
  assert.equal(next.id, second.id)
  assert(q.complete(next, 'HTTP 503', false, 6005, '1'))
  assert.equal(q.list()[0].due, 8005, 'the second retry still needs two seconds of backoff')
})

test('rate limiting on the final attempt holds a manual replay without burning a try', (t) => {
  const q = new Queue(':memory:')
  t.after(() => q.close())
  q.accept('evt_dead', 'invoice.paid', '{}', 0)
  for (const now of [0, 1000, 3000, 7000]) {
    const job = q.claim(now)!
    assert(q.complete(job, 'HTTP 429', false, now, now === 7000 ? '6' : null))
  }
  assert.equal(q.list()[0].state, 'dead')
  assert.equal(q.list()[0].attempts[0].wait, 0)
  assert(q.replay('evt_dead', 1, 7001))
  assert.equal(q.claim(12999), null)
  assert.equal(q.list()[0].attempts.length, 4)
  const next = q.claim(13000)!
  assert.deepEqual([next.run, next.step], [2, 1])
})
