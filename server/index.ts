import { mkdirSync } from 'node:fs'
import { createRelay } from './relay.ts'
mkdirSync('.local', { recursive: true })
const service = await createRelay(
  process.env.RELAY_DB ?? '.local/queue.sqlite',
  process.env.RELAY_SECRET || undefined,
)
if (!service.queue.list().length) {
  for (const type of ['invoice.paid', 'account.created', 'invoice.voided', 'invoice.paid']) {
    service.sample(type)
  }
}
const port = Number(process.env.PORT ?? 4312)
const server = service.app.listen(port, '127.0.0.1', () =>
  console.log('Switchyard · http://127.0.0.1:' + port),
)
let busy: Promise<boolean> | undefined
const timer = setInterval(() => {
  if (!busy)
    busy = service.work().finally(() => {
      busy = undefined
    })
}, 120)
for (const sig of ['SIGINT', 'SIGTERM'])
  process.once(sig, () => {
    clearInterval(timer)
    server.close(async () => {
      await busy
      await service.close()
    })
  })
