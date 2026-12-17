import { test, expect, type Page } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
const pause = async (page: Page, ms = 1600) => {
  if (process.env.RECORD) await page.waitForTimeout(ms)
}
const capture = async (page: Page, name: string) => {
  if (process.env.RECORD) await page.screenshot({ path: 'docs/' + name + '.png', fullPage: true })
}
const accessible = async (page: Page) => {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth))
    .toBe(true)
  const { violations } = await new AxeBuilder({ page }).analyze()
  expect(violations.map((v) => [v.id, v.nodes.map((n) => n.target)])).toEqual([])
}
test('network outage, duplicate and lost reply all preserve one write', async ({ page }) => {
  await page.goto('/')
  const mode = page.getByRole('combobox', { name: 'Receiver' })
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const side = page.getByRole('complementary')
  const writes = side.locator('.metrics strong').last()
  await expect(page.locator('.entry.sent,.entry .sent')).toHaveCount(4, { timeout: 12000 })
  await pause(page, 1200)
  for (const [key, title] of [
    ['offline', 'Network outage'],
    ['lose_ack', 'Lost reply'],
  ]) {
    await mode.selectOption(key)
    await expect(mode).toHaveValue(key)
    await pause(page, 1200)
    await button('Send event').click()
    await expect(side.getByText('Retrying')).toBeVisible()
    await button('Send duplicate').click()
    await expect(side.locator('.metrics strong').nth(1)).toHaveText('1')
    await expect(writes).toHaveText(key === 'offline' ? '0' : '1')
    await pause(page)
    if (key === 'offline') {
      await button('Payload').click()
      await expect(page.getByText('Verified · HMAC-SHA256')).toBeVisible()
      await pause(page)
      await button('Attempts').click()
    }
    await expect(side.getByText('Dead letter', { exact: true })).toBeVisible({ timeout: 15000 })
    await expect(side.getByText('Connection lost')).toHaveCount(4)
    await expect(side.getByText('Backoff · 4s')).toBeVisible()
    await capture(page, key === 'offline' ? 'outage' : 'lost-reply')
    if (key === 'offline') await accessible(page)
    await pause(page, 1600)
    await mode.selectOption('online')
    await expect(mode).toHaveValue('online')
    await pause(page, 750)
    await button('Replay').click()
    await expect(
      side.getByText(key === 'offline' ? '201 · Committed' : '200 · Already applied'),
    ).toBeVisible()
    await expect(writes).toHaveText('1')
    await expect(side.locator('.metrics strong').first()).toHaveText('5')
    await pause(page, 2000)
  }
  await capture(page, 'replay')
  await page.setViewportSize({ width: 390, height: 844 })
  await accessible(page)
  await capture(page, 'mobile')
})

test('replay stays on the older failure selected by the dead-letter filter', async ({ page }) => {
  await page.goto('/')
  const mode = page.getByRole('combobox', { name: 'Receiver' })
  const send = page.getByRole('button', { name: 'Send event', exact: true })
  const side = page.getByRole('complementary')
  const eventId = side.locator('code')
  await mode.selectOption('offline')
  await expect(mode).toHaveValue('offline')
  await send.click()
  await expect(side.getByText('Dead letter', { exact: true })).toBeVisible({ timeout: 15000 })
  const failed = await eventId.innerText()

  await mode.selectOption('online')
  await expect(mode).toHaveValue('online')
  await send.click()
  await expect(side.getByText('Delivered')).toBeVisible()
  await expect(eventId).not.toHaveText(failed)
  await page.getByRole('button', { name: /^Dead letter/ }).click()
  await expect(eventId).toHaveText(failed)
  await page.getByRole('button', { name: 'Replay', exact: true }).click()

  await expect(side.getByRole('heading', { name: 'Replay 1' })).toBeVisible()
  await expect(eventId).toHaveText(failed)
  await expect(page.locator('.entry[aria-pressed="true"] code')).toHaveText(failed)
  await expect(side.getByText('201 · Committed')).toBeVisible()
  await expect(side.getByText('Connection lost')).toHaveCount(4)
})

test('rate limit holds new deliveries until Retry-After expires even after switching online', async ({
  page,
}) => {
  await page.goto('/')
  const mode = page.getByRole('combobox', { name: 'Receiver' })
  const send = page.getByRole('button', { name: 'Send event', exact: true })
  const side = page.getByRole('complementary')
  await expect(page.locator('.entry .sent').first()).toBeVisible()
  await expect(page.locator('.entry .chip:not(.sent)')).toHaveCount(0)
  await mode.selectOption('rate_limit')
  await expect(mode).toHaveValue('rate_limit')
  await send.click()
  await expect(side.getByText('429 · Rate limited')).toBeVisible()
  await expect(side.getByText('Retry delay · 6s')).toBeVisible()
  const original = await side.locator('code').innerText()
  await mode.selectOption('online')
  await expect(mode).toHaveValue('online')
  await expect(page.getByText(/Receiver cooldown/)).toBeVisible()
  await send.click()
  await expect(side.locator('code')).not.toHaveText(original)
  await expect(side.locator('.metrics strong')).toHaveText(['0', '0', '0'])
  await page.getByRole('button', { name: new RegExp(original) }).click()
  await expect(side.locator('.metrics strong')).toHaveText(['1', '0', '0'])
  await capture(page, 'cooldown')
  await accessible(page)
  await page.setViewportSize({ width: 375, height: 812 })
  await accessible(page)
  await expect(side.getByText('Delivered')).toBeVisible({ timeout: 12000 })
  await expect(side.locator('.metrics strong')).toHaveText(['2', '0', '1'])
  await expect(page.getByText(/Receiver cooldown/)).toHaveCount(0)
  await expect(page.locator('.entry').first().getByText('Delivered')).toBeVisible()
})
