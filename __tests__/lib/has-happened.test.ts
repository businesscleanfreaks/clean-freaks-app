import { describe, expect, it } from 'vitest'
import { hasHappened } from '@/lib/business-time'

// 10 PM on Oct 14 in Los Angeles is already Oct 15 in UTC.
const NIGHT = new Date('2026-10-15T05:00:00.000Z')
const stored = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`) // how visit days are stored

describe('a clean counts as done once its day has come, unless cancelled (week 3)', () => {
  it("goes by the day in Los Angeles: tonight's clean has happened, tomorrow's has not", () => {
    expect(hasHappened({ status: 'SCHEDULED', date: stored('2026-10-14') }, NIGHT)).toBe(true)
    expect(hasHappened({ status: 'SCHEDULED', date: stored('2026-10-15') }, NIGHT)).toBe(false)
  })
  it('reads a plain "yyyy-MM-dd" as that day, not as UTC midnight', () => {
    expect(hasHappened({ status: 'SCHEDULED', date: '2026-10-14' }, NIGHT)).toBe(true)
    expect(hasHappened({ status: 'SCHEDULED', date: '2026-10-15' }, NIGHT)).toBe(false)
  })
  it('a cancelled or skipped clean never counts; one marked done does', () => {
    expect(hasHappened({ status: 'CANCELLED', date: stored('2026-10-01') }, NIGHT)).toBe(false)
    expect(hasHappened({ status: 'SKIPPED', date: stored('2026-10-01') }, NIGHT)).toBe(false)
    expect(hasHappened({ status: 'COMPLETED', date: stored('2026-10-01') }, NIGHT)).toBe(true)
  })
})
