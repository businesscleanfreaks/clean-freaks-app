import { describe, it, expect } from 'vitest'
import { buildSubcontractorPayLedger } from '@/lib/payout-calculator'

// Minimal cleaner-pay job; override only what each test needs.
function job(over: Record<string, any> = {}) {
  return {
    id: 'j1',
    date: new Date('2026-05-04T12:00:00Z'),
    scheduleId: 's1',
    subcontractorId: 'CL1',
    subcontractorPaid: false,
    // A flat-paid clean carries the monthly rate it was done at.
    subcontractorRate: 300,
    location: { id: 'L1', name: 'Office', client: { id: 'C1', name: 'Acme', cleanerPayType: 'FLAT_RATE' } },
    schedule: { subcontractorPayType: 'FLAT_RATE', defaultSubcontractorRate: 300 },
    addOnServices: [] as any[],
    ...over,
  }
}

describe('cleaner payout — FLAT_RATE', () => {
  it('owes the monthly rate ONCE no matter how many cleans, while any are unpaid', () => {
    const jobs = [job({ id: 'a' }), job({ id: 'b' }), job({ id: 'c' })]
    const { totalOwed, groups } = buildSubcontractorPayLedger(jobs)
    expect(groups.length).toBe(1)
    expect(totalOwed).toBe(300) // once — not 3x
  })

  it("pays what the cleans were done at, not the schedule's current rate", () => {
    // The schedule was moved to $340 without touching these cleans. Payables
    // used to show $340 while the payment recorded $300 (audit #8).
    const jobs = [job({ id: 'a', schedule: { subcontractorPayType: 'FLAT_RATE', defaultSubcontractorRate: 340 } })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(300)
  })

  it('splits a month whose rate changed partway through, clean by clean', () => {
    // Josh's rule 13: the new rate from its effective date. Two cleans at
    // $300, two at $400 = $350 for the month.
    const jobs = [
      job({ id: 'a', subcontractorRate: 300 }), job({ id: 'b', subcontractorRate: 300 }),
      job({ id: 'c', subcontractorRate: 400, scheduleId: 's2', payGroupId: 's1' }),
      job({ id: 'd', subcontractorRate: 400, scheduleId: 's2', payGroupId: 's1' }),
    ]
    const { totalOwed, groups } = buildSubcontractorPayLedger(jobs)
    expect(groups).toHaveLength(1)
    expect(totalOwed).toBe(350)
  })

  it("owes a split schedule's month once, not once per half", () => {
    // A pause or a change made going forward split the schedule (audit #6).
    const jobs = [job({ id: 'a' }), job({ id: 'b', scheduleId: 's2', payGroupId: 's1' })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(300)
  })

  it('owes nothing more for a month already paid, whatever happened after', () => {
    // Paid on the 12th; the 17th and 24th happened since (audit #7).
    const jobs = [job({ id: 'c' }), job({ id: 'd' })]
    expect(buildSubcontractorPayLedger(jobs, { settledMonths: new Set(['s1:2026-05']) }).totalOwed).toBe(0)
  })

  it('owes nothing once every clean in the month is paid', () => {
    const jobs = [job({ id: 'a', subcontractorPaid: true }), job({ id: 'b', subcontractorPaid: true })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(0)
  })
})

describe('cleaner payout — PER_CLEAN', () => {
  it('owes each unpaid clean its own rate; paid cleans drop off', () => {
    const perClean = (over: Record<string, any>) =>
      job({ subcontractorRate: 80, schedule: { subcontractorPayType: 'PER_CLEAN' }, ...over })
    const jobs = [
      perClean({ id: 'a' }),
      perClean({ id: 'b' }),
      perClean({ id: 'c', subcontractorPaid: true }),
    ]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(160) // a + b; c already paid
  })
})

describe('cleaner payout — add-on credit rules (who actually gets paid)', () => {
  it('credits the job cleaner only for add-ons nobody else performed', () => {
    const j = job({
      id: 'a',
      subcontractorRate: 80,
      subcontractorId: 'CL1',
      schedule: { subcontractorPayType: 'PER_CLEAN' },
      addOnServices: [
        { subcontractorRate: 10, vendorId: null, subcontractorId: null }, // unassigned → credited
        { subcontractorRate: 20, vendorId: null, subcontractorId: 'CL1' }, // same cleaner → credited
        { subcontractorRate: 40, vendorId: null, subcontractorId: 'CL2' }, // a DIFFERENT cleaner → NOT credited
        { subcontractorRate: 50, vendorId: 'V1', subcontractorId: null }, // an outside vendor → NOT credited
      ],
    })
    // 80 base + 10 + 20 = 110
    expect(buildSubcontractorPayLedger([j]).totalOwed).toBe(110)
  })
})

describe('cleaner payout — cancelled cleans (Josh 2026-08-24)', () => {
  const perClean = (over: Record<string, any> = {}) =>
    job({ subcontractorRate: 80, schedule: { subcontractorPayType: 'PER_CLEAN' }, ...over })

  it('pays the gas fee, not the rate, for a cancelled clean', () => {
    const jobs = [perClean({ id: 'a', status: 'CANCELLED', cancellationFee: 20 })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(20)
  })

  it('pays nothing for a cancelled clean with no fee charged', () => {
    const jobs = [perClean({ id: 'a', status: 'CANCELLED', cancellationFee: null })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(0)
  })

  it('adds the fee alongside the cleans that did happen', () => {
    const jobs = [
      perClean({ id: 'a' }),
      perClean({ id: 'b', status: 'CANCELLED', cancellationFee: 20 }),
    ]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(100) // 80 + 20
  })

  it('ignores add-ons on a cancelled clean · they did not happen either', () => {
    const jobs = [perClean({
      id: 'a',
      status: 'CANCELLED',
      cancellationFee: 20,
      addOnServices: [{ subcontractorRate: 50 }],
    })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(20)
  })

  it('still owes the flat monthly rate plus the fee when cleans happened', () => {
    const jobs = [job({ id: 'a' }), job({ id: 'b', status: 'CANCELLED', cancellationFee: 20 })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(320) // 300 + 20
  })

  it('a flat-rate month of nothing but cancellations owes the fees only', () => {
    const jobs = [
      job({ id: 'a', status: 'CANCELLED', cancellationFee: 20 }),
      job({ id: 'b', status: 'CANCELLED', cancellationFee: 20 }),
    ]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(40) // never the 300 rate
  })

  it('drops a cancelled clean once its fee has been paid out', () => {
    const jobs = [perClean({ id: 'a', status: 'CANCELLED', cancellationFee: 20, subcontractorPaid: true })]
    expect(buildSubcontractorPayLedger(jobs).totalOwed).toBe(0)
  })
})
