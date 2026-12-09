import { describe, expect, it } from 'vitest'
import { cleanerPayType, ownAddOnTotal } from '@/lib/cleaner-pay'

describe('which add-ons pay the visit\'s own cleaner', () => {
  it('only those nobody else did: not a vendor\'s, not a different cleaner\'s', () => {
    expect(ownAddOnTotal({
      subcontractorId: 'CL1',
      addOnServices: [
        { subcontractorRate: 10, vendorId: null, subcontractorId: null }, // unassigned: this cleaner
        { subcontractorRate: 20, vendorId: null, subcontractorId: 'CL1' }, // this cleaner
        { subcontractorRate: 40, vendorId: null, subcontractorId: 'CL2' }, // another cleaner: paid to them
        { subcontractorRate: 50, vendorId: 'V1', subcontractorId: null }, // a vendor: paid to them
      ],
    })).toBe(30)
  })
})

describe('how the cleaner is paid for a visit', () => {
  it("the schedule's arrangement, else the client's", () => {
    expect(cleanerPayType({ schedule: { subcontractorPayType: 'FLAT_RATE' }, location: { client: { cleanerPayType: 'PER_CLEAN' } } })).toBe('FLAT_RATE')
    expect(cleanerPayType({ schedule: null, location: { client: { cleanerPayType: 'FLAT_RATE' } } })).toBe('FLAT_RATE')
  })
})
