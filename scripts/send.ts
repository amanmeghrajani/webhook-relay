// Exercise the public ingress without using console-only endpoints.
import { randomBytes } from 'node:crypto'
import { sign } from '../server/signature.ts'
const secret = process.env.RELAY_SECRET
if (!secret) throw Error('Set the same RELAY_SECRET in the sender and relay processes.')
const id = 'evt_' + randomBytes(6).toString('hex')
const raw = Buffer.from(
  JSON.stringify({
    id,
    type: 'invoice.paid',
    data: { invoice: 'inv_201', amount_cents: 4900, currency: 'USD' },
  }),
)
for (const expected of [202, 200]) {
  const response = await fetch('http://127.0.0.1:' + (process.env.PORT ?? 4312) + '/hooks', {
    method: 'POST',
    body: raw,
    headers: { 'content-type': 'application/json', ...sign(secret, raw) },
  })
  console.log(response.status, await response.text())
  if (response.status !== expected) process.exitCode = 1
}
