import { describe, it, expect } from 'vitest'
import { completesTonight } from '@/lib/auto-complete'
import { whyKept } from '@/lib/schedule-end'

const d = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const schedule = (over = {}) => ({ isActive: true, endDate: null, pauseFrom: null, pauseTo: null, ...over })

describe('the nightly completion', () => {
  it('marks a visit the schedule covers', () => {
    expect(completesTonight({ date: d('2026-10-19'), clientActive: true, schedule: schedule() })).toBe(true)
  })

  it('marks a one-off job for an active client', () => {
    expect(completesTonight({ date: d('2026-10-19'), clientActive: true, schedule: null })).toBe(true)
  })

  it('skips a visit after the schedule ends, but not one on the last day', () => {
    expect(completesTonight({ date: d('2026-10-19'), clientActive: true, schedule: schedule({ endDate: d('2026-10-12') }) })).toBe(false)
    expect(completesTonight({ date: d('2026-10-12'), clientActive: true, schedule: schedule({ endDate: d('2026-10-12') }) })).toBe(true)
  })

  it('skips a visit inside a pause, open-ended or with an end', () => {
    expect(completesTonight({ date: d('2026-10-19'), clientActive: true, schedule: schedule({ pauseFrom: d('2026-10-10') }) })).toBe(false)
    expect(completesTonight({ date: d('2026-10-19'), clientActive: true, schedule: schedule({ pauseFrom: d('2026-10-10'), pauseTo: d('2026-10-25') }) })).toBe(false)
    expect(completesTonight({ date: d('2026-10-26'), clientActive: true, schedule: schedule({ pauseFrom: d('2026-10-10'), pauseTo: d('2026-10-25') }) })).toBe(true)
  })

  it('skips a stopped schedule and a client who has stopped', () => {
    expect(completesTonight({ date: d('2026-10-19'), clientActive: true, schedule: schedule({ isActive: false }) })).toBe(false)
    expect(completesTonight({ date: d('2026-10-19'), clientActive: false, schedule: schedule() })).toBe(false)
    expect(completesTonight({ date: d('2026-10-19'), clientActive: false, schedule: null })).toBe(false)
  })
})

describe('a client stopped with a date', () => {
  it('still gets its cleans before the stop marked done, and none from the stop on', () => {
    const stopped = { isActive: true, endDate: d('2026-12-13'), pauseFrom: d('2026-12-14'), pauseTo: null, pauseKind: 'CLIENT_STOP' }
    expect(completesTonight({ date: d('2026-12-10'), clientActive: false, schedule: stopped })).toBe(true)
    expect(completesTonight({ date: d('2026-12-14'), clientActive: false, schedule: stopped })).toBe(false)
    // A break on an inactive client's service is not a stop: nothing completes.
    expect(completesTonight({ date: d('2026-12-10'), clientActive: false, schedule: { ...stopped, pauseKind: 'BREAK' } })).toBe(false)
  })
})

describe('visits after a schedule ends', () => {
  const visit = (over = {}) => ({ subcontractorPaid: false, vendorPaid: false, overrides: [] as string[], invoiceLineItems: [], ...over })

  it('go unless they are a record or were placed by hand', () => {
    expect(whyKept(visit())).toBeNull()
    expect(whyKept(visit({ subcontractorPaid: true }))).toBe('paid')
    expect(whyKept(visit({ vendorPaid: true }))).toBe('paid')
    expect(whyKept(visit({ invoiceLineItems: [{ invoice: { status: 'SENT' } }] }))).toBe('invoiced')
    expect(whyKept(visit({ invoiceLineItems: [{ invoice: { status: 'DRAFT' } }] }))).toBeNull()
    expect(whyKept(visit({ overrides: ['date'] }))).toBe('moved')
  })
})
