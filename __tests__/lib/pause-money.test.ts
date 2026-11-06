import { describe, it, expect } from 'vitest'
import { pauseMonthEffect, type PauseMoneyInterval } from '@/lib/pause-money'

/**
 * Week 2: flat-rate breaks. Nothing is credited unless chosen, and a
 * flat-paid cleaner's month is reduced the same way or by a custom amount.
 *
 * A weekly Monday service, $1,000 a month to the client, $600 to the cleaner.
 * November 2026 has five Mondays: 2, 9, 16, 23, 30.
 */
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const NOV = [noon('2026-11-01'), noon('2026-11-30')] as const
const DEC = [noon('2026-12-01'), noon('2026-12-31')] as const

function service(pause: Partial<PauseMoneyInterval>, over: Partial<PauseMoneyInterval> = {}): PauseMoneyInterval[] {
  const base: PauseMoneyInterval = {
    id: 'a', startDate: noon('2026-09-07'), endDate: null, cadenceAnchor: noon('2026-09-07'),
    pauseFrom: null, pauseTo: null, frequency: 'WEEKLY', daysOfWeek: '[1]', monthlyPattern: null, customDates: null,
    defaultClientRate: 1000, defaultSubcontractorRate: 600, clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE',
    ...over,
  }
  // As lib/pause.ts leaves it: the interval ends the day before the break,
  // and a copy restarts the day after.
  const from = pause.pauseFrom!
  const ended: PauseMoneyInterval = { ...base, endDate: new Date(from.getTime() - 86_400_000), ...pause }
  if (!pause.pauseTo) return [ended]
  const restart: PauseMoneyInterval = { ...base, id: 'b', startDate: new Date(pause.pauseTo.getTime() + 86_400_000) }
  return [ended, restart]
}
const breakNov10to25 = { pauseFrom: noon('2026-11-10'), pauseTo: noon('2026-11-25'), pauseKind: 'BREAK' } // misses Nov 16 and 23

describe('a break on a flat-rate client', () => {
  it('no credit unless chosen: the client pays the month, the cleaner is paid the month', () => {
    expect(pauseMonthEffect(service({ ...breakNov10to25, pauseBilling: 'FULL', pauseCleanerMode: 'SAME' }), ...NOV))
      .toEqual({ clientCredit: 0, cleanerReduction: 0 })
  })

  it('the missed cleans\' share: 2 of 5 cleans, $400 off the client, and the cleaner\'s month the same way, $240', () => {
    expect(pauseMonthEffect(service({ ...breakNov10to25, pauseBilling: 'REDUCE', pauseCreditMode: 'VISITS', pauseCleanerMode: 'SAME' }), ...NOV))
      .toEqual({ clientCredit: 400, cleanerReduction: 240 })
  })

  it('a custom credit, once, in the month the break starts; the cleaner reduced by the same fraction', () => {
    const s = service({ ...breakNov10to25, pauseBilling: 'REDUCE', pauseCreditMode: 'CUSTOM', pauseCreditAmount: 150, pauseCleanerMode: 'SAME' })
    expect(pauseMonthEffect(s, ...NOV)).toEqual({ clientCredit: 150, cleanerReduction: 90 })
    expect(pauseMonthEffect(s, ...DEC)).toEqual({ clientCredit: 0, cleanerReduction: 0 })
  })

  it('a custom amount off the cleaner\'s month, whatever the client is credited', () => {
    expect(pauseMonthEffect(service({ ...breakNov10to25, pauseBilling: 'FULL', pauseCleanerMode: 'CUSTOM', pauseCleanerAmount: 50 }), ...NOV))
      .toEqual({ clientCredit: 0, cleanerReduction: 50 })
  })

  it('a break across two months credits each month its own share', () => {
    // Nov 23 to Dec 13: Nov 23 and 30 of 5; Dec 7 of Dec's 4 Mondays (7, 14, 21, 28).
    const s = service({ pauseFrom: noon('2026-11-23'), pauseTo: noon('2026-12-13'), pauseKind: 'BREAK', pauseBilling: 'REDUCE', pauseCreditMode: 'VISITS', pauseCleanerMode: 'SAME' })
    expect(pauseMonthEffect(s, ...NOV)).toEqual({ clientCredit: 400, cleanerReduction: 240 })
    expect(pauseMonthEffect(s, ...DEC)).toEqual({ clientCredit: 250, cleanerReduction: 150 })
  })

  it('never more than the month', () => {
    expect(pauseMonthEffect(service({ ...breakNov10to25, pauseBilling: 'REDUCE', pauseCreditMode: 'CUSTOM', pauseCreditAmount: 5000, pauseCleanerMode: 'CUSTOM', pauseCleanerAmount: 900 }), ...NOV))
      .toEqual({ clientCredit: 1000, cleanerReduction: 600 })
  })
})

describe('other services', () => {
  it('a per-clean client with a flat-paid cleaner: the cleaner loses the missed cleans\' share', () => {
    expect(pauseMonthEffect(service({ ...breakNov10to25, pauseBilling: 'REDUCE', pauseCleanerMode: 'SAME' }, { clientPayType: 'PER_CLEAN', defaultClientRate: 100 }), ...NOV))
      .toEqual({ clientCredit: 0, cleanerReduction: 240 })
  })

  it('an open-ended pause from Nov 16: the share after it starts (3 of 5)', () => {
    expect(pauseMonthEffect(service({ pauseFrom: noon('2026-11-16'), pauseTo: null, pauseKind: 'PAUSE', pauseBilling: 'REDUCE', pauseCreditMode: 'VISITS', pauseCleanerMode: 'SAME' }), ...NOV))
      .toEqual({ clientCredit: 600, cleanerReduction: 360 })
  })

  it('a pause made before this existed keeps crediting the client as before and never reduced the cleaner', () => {
    expect(pauseMonthEffect(service({ pauseFrom: noon('2026-11-10'), pauseTo: noon('2026-11-25') }), ...NOV))
      .toEqual({ clientCredit: 400, cleanerReduction: 0 })
  })

  it('no pause, no effect', () => {
    expect(pauseMonthEffect(service({ ...breakNov10to25 }), ...[noon('2026-10-01'), noon('2026-10-31')] as const))
      .toEqual({ clientCredit: 0, cleanerReduction: 0 })
  })
})
