export const modes = ['online', 'offline', 'lose_ack', 'rate_limit', 'reject_invoices'] as const
export type Mode = (typeof modes)[number]
export const maxAttempts = 4
export const states = {
  pending: 'Queued',
  active: 'Sending',
  retry: 'Retrying',
  dead: 'Dead letter',
  sent: 'Delivered',
}
export type State = keyof typeof states
export type Attempt = {
  run: number
  step: number
  started: number
  outcome: string
  resolution: 'accepted' | 'retry' | 'exhausted' | 'rejected' | null
  wait: number
  finished: number | null
}
export type Job = {
  id: string
  topic: string
  body: string
  state: State
  run: number
  step: number
  due: number
  received: number
  duplicates: number
  attempts: Attempt[]
  effects: number
}
export type Snapshot = { jobs: Job[]; mode: Mode; now: number; resumeAt: number }
