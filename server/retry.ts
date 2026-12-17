// Bound waits from a remote receiver so a bad value cannot suspend this demo indefinitely.
const limit = 24 * 60 * 60 * 1000

export function retryAfterMs(header: string | null, now: number): number {
  const value = header?.trim()
  if (!value) return 0
  if (/^\d+$/.test(value)) return Math.min(limit, Number(value) * 1000)

  // Date.parse alone accepts ambiguous strings such as negative or fractional seconds.
  // Only accept a round trip through the canonical HTTP date format.
  const instant = Date.parse(value)
  if (!Number.isFinite(instant) || new Date(instant).toUTCString() !== value) return 0
  return Math.min(limit, Math.max(0, instant - now))
}
