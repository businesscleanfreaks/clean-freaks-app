import { describe, expect, it } from 'vitest'
import { monthBounds, isValidPeriod, currentPeriod } from '@/lib/invoice-overview'

describe('period helpers', () => {
  it('produces inclusive month bounds', () => {
    const { start, end } = monthBounds('2026-02')
    expect(start.toISOString()).toBe('2026-02-01T00:00:00.000Z')
    // 2026 is not a leap year — February ends on the 28th.
    expect(end.toISOString()).toBe('2026-02-28T23:59:59.999Z')
  })

  it('handles December without rolling the year incorrectly', () => {
    const { start, end } = monthBounds('2026-12')
    expect(start.toISOString()).toBe('2026-12-01T00:00:00.000Z')
    expect(end.toISOString()).toBe('2026-12-31T23:59:59.999Z')
  })

  it('validates period strings', () => {
    expect(isValidPeriod('2026-07')).toBe(true)
    expect(isValidPeriod('2026-13')).toBe(false)
    expect(isValidPeriod('2026-00')).toBe(false)
    expect(isValidPeriod('July')).toBe(false)
    expect(isValidPeriod(null)).toBe(false)
  })

  it('zero-pads the current period', () => {
    expect(currentPeriod(new Date('2026-03-05T12:00:00Z'))).toBe('2026-03')
  })
})
