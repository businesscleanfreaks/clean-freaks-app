import { describe, expect, it } from 'vitest'
import {
  calculateDayPauseCredit,
  calculateVisitPauseCredit,
} from '@/lib/pause-credit'

describe('pause credit calculations', () => {
  it('uses skipped visits as a share of expected monthly visits', () => {
    expect(calculateVisitPauseCredit(400, 2, 5)).toBe(160)
    // Josh, Nov 18: 2 of 4 Saturdays off a $645 month is $322.50, to the cent.
    expect(calculateVisitPauseCredit(645, 2, 4)).toBe(322.5)
    expect(645 - calculateVisitPauseCredit(645, 2, 4)).toBe(322.5)
    // A share that doesn't come out even is rounded to the cent, never past the month.
    expect(calculateVisitPauseCredit(3925, 9, 23)).toBe(1535.87)
    expect(calculateVisitPauseCredit(100, 5, 4)).toBe(100)
  })

  it('uses paused calendar days as a share of days in the month', () => {
    expect(calculateDayPauseCredit(400, 7, 31)).toBe(90.32)
  })

  it('caps a day-based credit at the monthly rate', () => {
    expect(calculateDayPauseCredit(400, 40, 31)).toBe(400)
  })
})
