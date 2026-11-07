import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { firstCleanOptions, currentOption, nextCleans, sameDayClashes, clashDays, anchorAfterEdit } from '@/lib/first-clean'
import { calculateScheduleDates, type ScheduleDateParams } from '@/lib/schedule-dates'

/**
 * Checklist 1: every-two-weeks clients on the right weeks (February), and
 * CrossFit Montrose's regular and deeper cleans alternating, still six months
 * out. Week 2: the form lets you pick the week and warns when two services
 * at one place land on the same day.
 */

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-04T20:00:00.000Z')) // Wed Nov 4, noon in Los Angeles
})
afterAll(() => vi.useRealTimers())

const series = (frequency: string, days: number[], start: string, over: Partial<ScheduleDateParams> = {}): ScheduleDateParams => ({
  frequency, startDate: start, cadenceAnchor: start, daysOfWeek: JSON.stringify(days),
  monthlyPattern: null, customDates: null, excludedDates: null, endDate: null, ...over,
})
const keys = (dates: Date[]) => dates.map(d => d.toISOString().slice(0, 10))

describe('the first-clean week', () => {
  it('every two weeks on Mondays, set up on a Wednesday: next Monday or the one after', () => {
    // This Monday (Nov 2) has passed, so the choice is Nov 9 or Nov 16.
    expect(firstCleanOptions('BI_WEEKLY', [1], '2026-11-04')).toEqual([
      { date: '2026-11-09', weekOf: '2026-11-08' },
      { date: '2026-11-16', weekOf: '2026-11-15' },
    ])
  })

  it('set up on the clean day itself, this week is still a choice', () => {
    expect(firstCleanOptions('BI_WEEKLY', [1], '2026-11-02').map(o => o.date)).toEqual(['2026-11-02', '2026-11-09'])
  })

  it('every three weeks on Tuesday and Friday: one choice per week of the cycle', () => {
    expect(firstCleanOptions('EVERY_3_WEEKS', [5, 2], '2026-11-04').map(o => o.date)).toEqual(['2026-11-06', '2026-11-10', '2026-11-17'])
  })

  it('no choice for weekly, monthly, or before a day is picked', () => {
    expect(firstCleanOptions('WEEKLY', [1], '2026-11-04')).toEqual([])
    expect(firstCleanOptions('MONTHLY', [1], '2026-11-04')).toEqual([])
    expect(firstCleanOptions('BI_WEEKLY', [], '2026-11-04')).toEqual([])
  })

  it('says which week an existing client is on', () => {
    // Every other Monday from Sep 7: ... Nov 2, Nov 16, Nov 30.
    const options = firstCleanOptions('BI_WEEKLY', [1], '2026-11-04')
    expect(currentOption(options, 'BI_WEEKLY', '2026-09-07')).toBe(1)
    expect(options[1].date).toBe('2026-11-16')
    expect(currentOption(options, 'BI_WEEKLY', '2026-09-14')).toBe(0)
  })

  it('the pick is what gets built: starting Nov 16 cleans Nov 16, Nov 30, Dec 14, Dec 28', () => {
    expect(nextCleans(series('BI_WEEKLY', [1], '2026-11-16'), '2026-11-04')).toEqual(['2026-11-16', '2026-11-30', '2026-12-14', '2026-12-28'])
  })
})

describe('every-two-weeks clients in February', () => {
  it('a Monday client from Sep 7 cleans Feb 8 and Feb 22, 2027, and not the Mondays between', () => {
    const feb = keys(calculateScheduleDates(series('BI_WEEKLY', [1], '2026-09-07'), new Date('2027-02-28T12:00:00Z')))
      .filter(d => d.startsWith('2027-02'))
    expect(feb).toEqual(['2027-02-08', '2027-02-22'])
  })
})

describe('CrossFit Montrose: regular and deeper cleans alternate', () => {
  // Regular every other Tuesday from Oct 6; deeper the Tuesdays between, from Oct 13.
  const regular = series('BI_WEEKLY', [2], '2026-10-06')
  const deeper = series('BI_WEEKLY', [2], '2026-10-13')

  it('never land on the same day over the next six months', () => {
    expect(sameDayClashes(regular, [{ label: 'Deeper clean', params: deeper }], '2026-11-04')).toEqual([])
  })

  it('still alternate six months out: in May 2027 every Tuesday has exactly one of them', () => {
    const may = new Date('2027-05-31T12:00:00Z')
    const r = keys(calculateScheduleDates(regular, may)).filter(d => d.startsWith('2027-05'))
    const d = keys(calculateScheduleDates(deeper, may)).filter(x => x.startsWith('2027-05'))
    expect(r).toEqual(['2027-05-04', '2027-05-18'])
    expect(d).toEqual(['2027-05-11', '2027-05-25'])
  })

  it('put on the same week by mistake, every clean is reported as landing together', () => {
    const wrong = series('BI_WEEKLY', [2], '2026-10-20') // same weeks as the regular clean
    const clashes = sameDayClashes(wrong, [{ label: 'Regular clean', params: regular }], '2026-11-04')
    expect(clashes).toHaveLength(1)
    expect(clashes[0].label).toBe('Regular clean')
    expect(clashes[0].dates.slice(0, 3)).toEqual(['2026-11-17', '2026-12-01', '2026-12-15'])
    expect(clashDays(clashes[0].dates)).toMatch(/^Nov 17, Dec 1 and \d+ more$/)
  })

  it('a service that has ended does not count', () => {
    const ended = series('BI_WEEKLY', [2], '2026-10-06', { endDate: '2026-10-31' })
    expect(sameDayClashes(regular, [{ label: 'Old', params: ended }], '2026-11-04')).toEqual([])
  })
})

describe('the weeks after an edit', () => {
  const at = (k: string) => new Date(`${k}T12:00:00.000Z`)

  it('a week picked on purpose is the week', () => {
    expect(anchorAfterEdit({ startDate: at('2026-09-07'), cadenceAnchor: at('2026-09-07') }, { cadenceAnchor: '2026-11-16' }, '2026-11-04'))
      .toBe('2026-11-16')
  })

  it('a schedule not started yet moves to the weeks of its new start', () => {
    const next = at('2026-11-16')
    expect(anchorAfterEdit({ startDate: at('2026-11-09'), cadenceAnchor: at('2026-11-09') }, { startDate: next }, '2026-11-04')).toBe(next)
  })

  it('a running schedule keeps its weeks when its start date is saved again', () => {
    const anchor = at('2026-09-07')
    expect(anchorAfterEdit({ startDate: at('2026-09-07'), cadenceAnchor: anchor }, { startDate: at('2026-09-07') }, '2026-11-04')).toBe(anchor)
  })

  it('a restarted half (its weeks count from the original series) keeps them', () => {
    const anchor = at('2026-09-07')
    expect(anchorAfterEdit({ startDate: at('2026-11-26'), cadenceAnchor: anchor }, { startDate: at('2026-11-30') }, '2026-11-04')).toBe(anchor)
  })
})
