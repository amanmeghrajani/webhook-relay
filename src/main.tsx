import { useState, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  Braces,
  Layers,
  Server,
  Send,
  CopyPlus,
  RotateCw,
  Check,
  OctagonX,
  ShieldCheck,
  Activity,
  ArrowUpRight,
  ChevronRight,
  Loader,
  History,
  Code2,
  WifiOff,
  Timer,
} from 'lucide-react'
import { type Snapshot, type Mode, type Job, type State, states, maxAttempts } from './model'
import '@fontsource-variable/space-grotesk'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './style.css'

// Use the viewer's calendar. UTC string prefixes and rolling 24-hour windows both miss local midnight.
const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString()
const clock = new Intl.DateTimeFormat('en-GB', { timeStyle: 'medium', hourCycle: 'h23' })
const calendar = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
})
const detail = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
  timeZoneName: 'shortOffset',
})

function Timestamp({ value, dated }: { value: number; dated: boolean }) {
  return (
    <time dateTime={new Date(value).toISOString()} title={detail.format(value)}>
      {clock.format(value)}
      {dated && <span> {calendar.format(value)}</span>}
    </time>
  )
}

const running = (j: Job) => ['active', 'retry', 'pending'].includes(j.state)
const options: Record<Mode, string> = {
  online: 'Online',
  offline: 'Network outage',
  lose_ack: 'Lost reply',
  rate_limit: 'Rate limit',
  reject_invoices: 'Reject invoices',
}
function Chip({ state }: { state: State }) {
  const Icon = state === 'sent' ? Check : state === 'dead' ? OctagonX : Loader
  return (
    <span className={'chip ' + state}>
      <Icon size={14} />
      {states[state]}
    </span>
  )
}
function Cable({ broken = false }) {
  return (
    <svg
      className={broken ? 'cable cut' : 'cable'}
      viewBox="0 0 180 60"
      aria-hidden="true"
      preserveAspectRatio="none"
    >
      {[8, 21, 39, 52].map((y, i) => (
        <path
          key={y}
          d={`M0 30 C50 30 43 ${y} 85 ${y} S126 30 180 30`}
          stroke="currentColor"
          strokeWidth="1.2"
          opacity={0.2 + i * 0.12}
          fill="none"
        />
      ))}
      <path
        d="M0 30H180"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeDasharray={broken ? '4 8' : '2 2'}
      />
      <rect x="80" y="26" width="12" height="8" rx="2" fill="currentColor" />
    </svg>
  )
}
function deliveryMessage(job: Job, now: number, resumeAt: number) {
  if (job.state === 'dead') {
    return job.attempts[0]?.resolution === 'rejected'
      ? 'The receiver rejected this invoice. Restore invoice support before replaying.'
      : 'Retry limit reached. Restore the receiver and replay.'
  }
  if (job.state === 'sent') return 'Acknowledged by the receiver.'
  if (job.state !== 'active' && resumeAt > now)
    return 'Held until the receiver allows more deliveries.'
  if (job.state === 'retry')
    return 'Next attempt in ' + Math.max(0, Math.ceil((job.due - now) / 1000)) + 's'
  return 'Waiting for the receiver…'
}

function attemptLabel(a: Job['attempts'][number]) {
  if (a.resolution === 'rejected') return 'Dead letter · no automatic retry'
  if (a.resolution === 'exhausted') return 'Moved to dead letter'
  if (a.wait) {
    const limited = a.outcome.startsWith('429') || a.outcome === 'HTTP 503'
    return (limited ? 'Retry delay · ' : 'Backoff · ') + a.wait / 1000 + 's'
  }
  return 'Attempt ' + a.step + ' / ' + maxAttempts
}

function Inspector({
  job,
  now,
  resumeAt,
  act,
  busy,
}: {
  job: Job
  now: number
  resumeAt: number
  act: (url: string, data?: object) => void
  busy: boolean
}) {
  const [tab, setTab] = useState('Attempts')
  const dated = !sameDay(job.received, now)
  return (
    <aside className="panel inspector" aria-label="Event inspector">
      <div className="intro">
        <div className="between">
          <h2>{job.topic}</h2>
          <Chip state={job.state} />
        </div>
        <code>{job.id}</code>
        {dated && (
          <p className="received">
            Received <Timestamp value={job.received} dated />
          </p>
        )}
      </div>
      <div className="metrics">
        <span>
          <strong>{job.attempts.length}</strong>Attempts
        </span>
        <span>
          <strong>{job.duplicates}</strong>Duplicates
        </span>
        <span title="Unique effects committed by the receiver">
          <strong>{job.effects}</strong>Writes
        </span>
      </div>
      <div className="actions">
        <button onClick={() => act('jobs/' + job.id + '/duplicate')} disabled={busy}>
          <CopyPlus />
          Send duplicate
        </button>
        {job.state === 'dead' && (
          <button
            className="orange"
            onClick={() => act('jobs/' + job.id + '/replay', { run: job.run })}
            disabled={busy}
          >
            <RotateCw />
            Replay
          </button>
        )}
      </div>
      <div className="tabs" aria-label="Event detail" role="group">
        <button aria-pressed={tab === 'Attempts'} onClick={() => setTab('Attempts')}>
          <History />
          Attempts
        </button>
        <button aria-pressed={tab === 'Payload'} onClick={() => setTab('Payload')}>
          <Code2 />
          Payload
        </button>
      </div>
      {tab === 'Payload' ? (
        <div className="payload">
          <p>
            <ShieldCheck />
            Verified · HMAC-SHA256
          </p>
          <pre>{JSON.stringify(JSON.parse(job.body), null, 2)}</pre>
        </div>
      ) : (
        <>
          <div className="outcome" role="status">
            {deliveryMessage(job, now, resumeAt)}
          </div>
          <ol>
            {job.attempts.map((a, i) => (
              <li key={a.run + '-' + a.step}>
                {(i === 0 || job.attempts[i - 1].run !== a.run) && (
                  <h3>{a.run === 1 ? 'Original delivery' : 'Replay ' + (a.run - 1)}</h3>
                )}
                <div className="attempt">
                  <span
                    className={
                      'node ' + (a.resolution === 'accepted' ? 'ok' : a.resolution ? 'bad' : '')
                    }
                  >
                    {a.step}
                  </span>
                  <div>
                    {a.outcome}
                    <small>{attemptLabel(a)}</small>
                  </div>
                  <Timestamp value={a.started} dated={dated || !sameDay(a.started, now)} />
                </div>
              </li>
            ))}
          </ol>
        </>
      )}
    </aside>
  )
}

function App() {
  const [snapshot, update] = useState<Snapshot>({ now: 0, jobs: [], mode: 'online', resumeAt: 0 })
  const [selected, select] = useState(''),
    [filter, setFilter] = useState('All'),
    [type, setType] = useState('invoice.paid')
  const [busy, setBusy] = useState(false),
    [offline, lost] = useState(false),
    [error, report] = useState('')
  const generation = useRef(0)
  const refresh = async () => {
    const current = ++generation.current
    try {
      const response = await fetch('/api/state', { signal: AbortSignal.timeout(3000) })
      if (!response.ok) throw Error()
      const next = await response.json()
      if (current === generation.current) {
        update(next)
        lost(false)
      }
    } catch {
      if (current === generation.current) lost(true)
    }
  }
  useEffect(() => {
    let active = true,
      timer: number
    async function poll() {
      await refresh()
      if (active) timer = window.setTimeout(poll, 500)
    }
    poll()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [])
  const act = async (url: string, data: object = {}) => {
    setBusy(true)
    report('')
    try {
      const response = await fetch('/api/' + url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(data),
        signal: AbortSignal.timeout(4000),
      })
      if (!response.ok) throw Error('The delivery changed. Check its latest status.')
      if (url === 'send') {
        select((await response.json()).id)
        setFilter('All')
      }
      if (url.endsWith('/replay')) {
        // A filter can show an older event without an explicit row click. Pin it before it
        // leaves the dead-letter queue, or the inspector will jump to the newest delivery.
        select(job.id)
        setFilter('All')
      }
      await refresh()
    } catch (e) {
      report((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const { jobs, mode, now, resumeAt } = snapshot
  const cooling = resumeAt > now
  const throttled = mode === 'rate_limit' || cooling
  const groups: Record<string, Job[]> = {
    All: jobs,
    'In flight': jobs.filter(running),
    'Dead letter': jobs.filter((j) => j.state === 'dead'),
    Delivered: jobs.filter((j) => j.state === 'sent'),
  }
  const list = groups[filter]
  const job = list.find((j) => j.id === selected) ?? list[0]
  const blocked = busy || offline
  return (
    <>
      <header>
        <div className="wrap between">
          <div className="brand">
            <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
              <path d="M2 9H10L22 23H30M2 23H10L22 9H30" stroke="#ff824a" strokeWidth="5" />
              <path d="M24 3L30 9L24 15" stroke="#ff824a" strokeWidth="3" />
            </svg>
            Switchyard <span>Webhook relay</span>
          </div>
          <div className="live" role="status">
            {offline ? (
              <>
                <WifiOff />
                API disconnected
              </>
            ) : (
              <>
                <i />
                Local sandbox
              </>
            )}
          </div>
        </div>
      </header>
      <main className="wrap">
        <div className="toolbar between">
          <h1>Delivery log</h1>
          <div className="sender">
            <select value={type} aria-label="Event type" onChange={(e) => setType(e.target.value)}>
              {['invoice.paid', 'account.created', 'invoice.voided'].map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
            <button className="orange" disabled={blocked} onClick={() => act('send', { type })}>
              <Send />
              Send event
            </button>
          </div>
        </div>
        <div className="network panel">
          <div className="point">
            <span className="icon">
              <Braces />
            </span>
            <div>
              <small>Source</small>Billing API
            </div>
          </div>
          <Cable />
          <div className="point">
            <span className="icon">
              <Layers />
            </span>
            <div>
              <small>Durable queue</small>
              {groups['In flight'].length} in flight
            </div>
          </div>
          <Cable broken={mode !== 'online' || cooling} />
          <div
            className={'point end ' + (throttled ? 'limited' : mode !== 'online' ? 'broken' : '')}
          >
            <span className="icon">{throttled ? <Timer /> : <Server />}</span>
            <label>
              <small>Receiver</small>
              <select
                value={mode}
                disabled={blocked}
                onChange={(e) => act('mode', { mode: e.target.value })}
              >
                {Object.entries(options).map(([key, name]) => (
                  <option key={key} value={key}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
        {throttled ? (
          <div className="cooldown notice">
            <Timer />
            {cooling ? (
              <>
                <strong role="timer">{Math.ceil((resumeAt - now) / 1000)}s</strong>
                <span role="status">
                  Receiver cooldown. New events stay queued until Retry-After expires.
                </span>
              </>
            ) : (
              <span>
                Each request gets HTTP 429 and a six-second Retry-After. Switch to Online to
                recover.
              </span>
            )}
          </div>
        ) : (
          mode !== 'online' && (
            <p className="notice">
              {mode === 'reject_invoices' ? <OctagonX /> : <WifiOff />}
              {mode === 'reject_invoices'
                ? 'Invoices receive HTTP 422. Account events still go through.'
                : mode === 'offline'
                  ? 'The receiver drops connections before writing.'
                  : 'The receiver commits once, then drops each reply.'}
            </p>
          )
        )}
        {error && <p role="alert">{error}</p>}
        <div className="layout">
          <section className="panel log" aria-label="Deliveries">
            <div role="group" className="tabs" aria-label="Delivery filters">
              {Object.entries(groups).map(([f, items]) => (
                <button key={f} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                  {f}
                  <b>{items.length}</b>
                </button>
              ))}
            </div>
            <div className="row columns" aria-hidden="true">
              <span>Event</span>
              <span>Status</span>
              <span>Tries</span>
              <span>Received</span>
            </div>
            <div className="events">
              {list.map((j) => (
                <button
                  className="entry row"
                  key={j.id}
                  aria-pressed={job.id === j.id}
                  onClick={() => select(j.id)}
                >
                  <span className="event-name">
                    <ArrowUpRight />
                    {j.topic}
                    <code>{j.id}</code>
                  </span>
                  <Chip state={j.state} />
                  <span>{j.attempts.length}</span>
                  <Timestamp value={j.received} dated={!sameDay(j.received, now)} />
                  <ChevronRight />
                </button>
              ))}
              {!list.length && (
                <div className="blank">
                  <Activity />
                  No events in this view.
                </div>
              )}
            </div>
          </section>
          {job ? (
            <Inspector
              key={job.id}
              job={job}
              now={now}
              resumeAt={resumeAt}
              act={act}
              busy={blocked}
            />
          ) : (
            <div className="panel blank">Select another filter to inspect a delivery.</div>
          )}
        </div>
        <footer>Local HTTP receiver · Signed requests · Synthetic billing events</footer>
      </main>
    </>
  )
}
createRoot(document.getElementById('root')!).render(<App />)
