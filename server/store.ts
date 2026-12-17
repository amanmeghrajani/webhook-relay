import { DatabaseSync } from 'node:sqlite'
import { retryAfterMs } from './retry.ts'
import { maxAttempts, type Job, type Attempt } from '../src/model.ts'
export const backoff = (step: number) => Math.min(8000, 1000 * 2 ** (step - 1))
type Row = Omit<Job, 'attempts' | 'effects'>
type Lease = Pick<Row, 'id' | 'body' | 'run' | 'step'>
export class Queue {
  readonly db: DatabaseSync
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA busy_timeout=3000;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS jobs (
   id TEXT PRIMARY KEY,topic TEXT NOT NULL,body TEXT NOT NULL,
   state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','active','retry','dead','sent')),
   run INTEGER NOT NULL DEFAULT 1,step INTEGER NOT NULL DEFAULT 0,received INTEGER NOT NULL,
   due INTEGER NOT NULL,duplicates INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX IF NOT EXISTS ready ON jobs(due) WHERE state IN ('active','pending','retry');
  CREATE TABLE IF NOT EXISTS attempts(
   id TEXT NOT NULL REFERENCES jobs(id),run INTEGER NOT NULL,step INTEGER NOT NULL,started INTEGER NOT NULL,
   outcome TEXT NOT NULL DEFAULT 'In flight',wait INTEGER NOT NULL DEFAULT 0,finished INTEGER,
   PRIMARY KEY(id,run,step)
  ) STRICT;
  -- One destination in this demo. The worker must respect its limit across restarts.
  CREATE TABLE IF NOT EXISTS cooldown (
   receiver INTEGER PRIMARY KEY CHECK(receiver=1),resume_at INTEGER NOT NULL
  ) STRICT;
  INSERT OR IGNORE INTO cooldown VALUES(1,0);
  -- The synthetic receiver owns this ledger, independent of sender state.
  CREATE TABLE IF NOT EXISTS effects(id TEXT PRIMARY KEY,created INTEGER NOT NULL) STRICT;`)
  }
  private transaction<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  accept(id: string, topic: string, body: string, now = Date.now()) {
    return this.transaction(() => {
      const insert = this.db.prepare(
        'INSERT OR IGNORE INTO jobs (id,topic,body,received,due) VALUES(?,?,?,?,?)',
      )
      if (insert.run(id, topic, body, now, now).changes) return 'queued'
      const dup = this.db.prepare('UPDATE jobs SET duplicates=duplicates+1 WHERE id=? AND body=?')
      return dup.run(id, body).changes ? 'duplicate' : 'conflict'
    })
  }
  resumeAt(): number {
    return Number(
      this.db.prepare('SELECT resume_at FROM cooldown WHERE receiver=1').get()!.resume_at,
    )
  }
  claim(now = Date.now()): Lease | null {
    return this.transaction(() => {
      // An expired lease says nothing about whether the receiver committed.
      const expired = this.db
        .prepare("SELECT * FROM jobs WHERE state='active' AND due<=?")
        .all(now) as Row[]
      for (const row of expired) this.finishLease(row, 'Lease expired', false, now)
      if (this.resumeAt() > now) return null
      const row = this.db
        .prepare(
          `SELECT * FROM jobs WHERE state IN ('pending','retry') AND due<=?
    ORDER BY due,rowid LIMIT 1`,
        )
        .get(now) as Row | undefined
      if (!row) return null
      const { id, run, body } = row,
        step = row.step + 1
      this.db
        .prepare("UPDATE jobs SET state='active',step=?,due=? WHERE id=?")
        .run(step, now + 5000, id)
      this.db
        .prepare('INSERT INTO attempts(id,run,step,started) VALUES(?,?,?,?)')
        .run(id, run, step, now)
      return { id, run, step, body }
    })
  }
  private finishLease(
    { id, run, step }: Lease,
    outcome: string,
    ok: boolean,
    now: number,
    delay = 0,
  ) {
    const state = ok ? 'sent' : step === maxAttempts ? 'dead' : 'retry'
    const wait = state === 'retry' ? Math.max(backoff(step), delay) : 0
    const updated = this.db
      .prepare("UPDATE jobs SET state=?,due=? WHERE id=? AND run=? AND step=? AND state='active'")
      .run(state, now + wait, id, run, step)
    if (!updated.changes) return false
    // Only a current lease can extend the deadline. Even a final attempt can rate-limit
    // other events and operator replays. A shorter overlapping response cannot shorten it.
    if (delay > 0) {
      this.db
        .prepare('UPDATE cooldown SET resume_at=max(resume_at,?) WHERE receiver=1')
        .run(now + delay)
    }
    this.db
      .prepare('UPDATE attempts SET outcome=?,wait=?,finished=? WHERE id=? AND run=? AND step=?')
      .run(outcome, wait, now, id, run, step)
    return true
  }
  complete(
    lease: Lease,
    outcome: string,
    ok: boolean,
    now = Date.now(),
    retryAfter: string | null = null,
  ) {
    const delay = ok ? 0 : retryAfterMs(retryAfter, now)
    return this.transaction(() => this.finishLease(lease, outcome, ok, now, delay))
  }
  replay(id: string, run: number, now = Date.now()) {
    return (
      this.db
        .prepare(
          "UPDATE jobs SET state='pending',run=run+1,step=0,due=? WHERE id=? AND state='dead' AND run=?",
        )
        .run(now, id, run).changes === 1
    )
  }
  apply(id: string) {
    return (
      this.db.prepare('INSERT OR IGNORE INTO effects VALUES(?,?)').run(id, Date.now()).changes === 1
    )
  }
  list(): Job[] {
    const rows = this.db
      .prepare(
        `SELECT jobs.*,(SELECT count(*) FROM effects WHERE effects.id=jobs.id) effects
   FROM jobs ORDER BY jobs.rowid DESC`,
      )
      .all() as Omit<Job, 'attempts'>[]
    const events = this.db.prepare(
      'SELECT run,step,started,finished,outcome,wait FROM attempts WHERE id=? ORDER BY run DESC,step DESC',
    )
    return rows.map((row) => ({ ...row, attempts: events.all(row.id) as Attempt[] }))
  }
  close() {
    this.db.close()
  }
}
