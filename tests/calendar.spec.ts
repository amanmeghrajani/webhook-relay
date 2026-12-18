import { test, expect } from '@playwright/test'
import type { Snapshot } from '../src/model'

test.use({ timezoneId: 'America/Chicago' })

test('a live delivery gains local dates across midnight even on the same UTC day', async ({
  page,
}) => {
  // In Chicago these times straddle New Year. Both ISO strings begin with January 1.
  const received = Date.parse('2027-01-01T05:59:59Z')
  const retried = received + 1000
  const state: Snapshot = {
    mode: 'online',
    resumeAt: 0,
    now: received,
    jobs: [
      {
        id: 'evt_midnight',
        topic: 'account.created',
        body: '{}',
        state: 'retry',
        run: 1,
        step: 1,
        due: retried,
        received,
        duplicates: 0,
        effects: 1,
        attempts: [
          {
            run: 1,
            step: 1,
            started: received,
            finished: received,
            outcome: 'Connection lost',
            resolution: 'retry',
            wait: 1000,
          },
        ],
      },
    ],
  }
  await page.route('**/api/state', (route) => route.fulfill({ json: state }))
  await page.goto('/')
  const receipt = page.locator('.entry time')
  const times = page.locator('.attempt time')
  await expect(receipt).toHaveText('23:59:59')
  await expect(times).toHaveText(['23:59:59'])

  state.now = retried
  const job = state.jobs[0]
  job.state = 'sent'
  job.step = 2
  job.attempts.unshift({
    run: 1,
    step: 2,
    started: retried,
    finished: retried,
    outcome: '200 · Already applied',
    resolution: 'accepted',
    wait: 0,
  })
  await expect(receipt).toContainText('31 Dec 2026')
  await expect(receipt).toHaveAttribute('datetime', new Date(received).toISOString())
  await expect(times).toHaveText([/00:00:00\s*1 Jan 2027/, /23:59:59\s*31 Dec 2026/])
  await expect(times.first()).toHaveAttribute('datetime', new Date(retried).toISOString())
  await expect(times.first()).toHaveAttribute('title', /GMT-6/)
  await page.setViewportSize({ width: 320, height: 740 })
  const mobileReceipt = page.locator('aside .received')
  await expect(mobileReceipt).toBeVisible()
  await expect(mobileReceipt).toContainText('31 Dec 2026')
  await expect(times.first()).toBeVisible()
  expect(await page.locator('ol').evaluate((list) => list.scrollWidth <= list.clientWidth)).toBe(
    true,
  )
})
