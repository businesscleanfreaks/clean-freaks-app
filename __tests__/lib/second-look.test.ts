import { describe, expect, it } from 'vitest'
import { secondLookReasons, type SecondLookVisit } from '@/lib/second-look'

const visit = (over: Partial<SecondLookVisit> = {}): SecondLookVisit => ({
  status: 'SCHEDULED',
  clientRate: 100,
  subcontractorRate: 60,
  subcontractorId: 'maggie',
  scheduleId: 's1',
  cancellationFee: null,
  clientCredit: null,
  usualCleanerCut: null,
  overrides: [],
  cleanerName: 'Maggie',
  schedule: { subcontractorId: 'maggie', defaultClientRate: 100, defaultSubcontractorRate: 60, usualCleanerName: 'Maggie' },
  cleanerExtras: [],
  ...over,
})

describe('second look reasons', () => {
  it('lists nothing for a visit that ran as scheduled', () => {
    expect(secondLookReasons(visit())).toEqual([])
  })

  it('lists a skip with its money choices', () => {
    expect(secondLookReasons(visit({ status: 'CANCELLED', cancellationFee: 50 }))).toEqual(['Skipped (fee $50.00, passed to the cleaner)'])
    expect(secondLookReasons(visit({ status: 'CANCELLED', clientCredit: 150, usualCleanerCut: 100 })))
      .toEqual(["Skipped (client credit $150.00, $100.00 off the cleaner's month)"])
  })

  it('lists a substitute, prices that differ, extra pay and a move', () => {
    expect(secondLookReasons(visit({
      subcontractorId: 'ana', cleanerName: 'Ana', clientRate: 120, subcontractorRate: 70, overrides: ['date', 'cleaner'],
      cleanerExtras: [{ amount: 25, reason: 'First clean' }],
    }))).toEqual([
      'Covered by Ana instead of Maggie',
      'Client price $120.00 (usually $100.00)',
      'Cleaner pay $70.00 (usually $60.00)',
      'Extra cleaner pay $25.00: First clean',
      'Moved to another day',
    ])
  })

  it('lists a one-off clean', () => {
    expect(secondLookReasons(visit({ scheduleId: null, schedule: null, clientRate: 80 }))).toEqual(['One-off clean at $80.00'])
  })
})
