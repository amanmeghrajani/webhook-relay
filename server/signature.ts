import { createHmac, timingSafeEqual } from 'node:crypto'
export type Key = string | Buffer
export function sign(key: Key, raw: Buffer, timestamp = Date.now()) {
  const ts = Math.floor(timestamp / 1000).toString()
  const digest = createHmac('sha256', key)
    .update(ts + '.')
    .update(raw)
    .digest('hex')
  return { 'x-relay-time': ts, 'x-relay-signature': 'v1=' + digest }
}
export function verify(
  key: Key,
  raw: Buffer,
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
) {
  const ts = headers['x-relay-time'],
    signature = headers['x-relay-signature']
  if (
    typeof ts !== 'string' ||
    !/^\d{10}$/.test(ts) ||
    typeof signature !== 'string' ||
    !/^v1=[a-f0-9]{64}$/.test(signature)
  )
    return false
  if (Math.abs(Math.floor(now / 1000) - Number(ts)) > 300) return false
  const expected = sign(key, raw, Number(ts) * 1000)['x-relay-signature']
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
}
