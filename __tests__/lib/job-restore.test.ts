import { describe, it, expect } from "vitest"
import { restoredJobFields, type RestorableJob } from "@/lib/job-cancellation"

const skipped: RestorableJob = {
  clientRate: 0,
  subcontractorRate: 0,
  schedule: { defaultClientRate: 120, defaultSubcontractorRate: 70 },
}

/** A skip's credit and its cut off the cleaner's month go when the clean is back. */
const dropsSkipMoney = { clientCredit: null, usualCleanerCut: null }

describe("restoring a cancelled clean", () => {
  it("recovers the schedule's rates for a skipped clean and drops its fee", () => {
    expect(restoredJobFields(skipped)).toEqual({ clientRate: 120, subcontractorRate: 70, cancellationFee: null, ...dropsSkipMoney })
  })

  it("keeps rates the clean still has", () => {
    expect(restoredJobFields({ ...skipped, clientRate: 95, subcontractorRate: 60 })).toEqual({ cancellationFee: null, ...dropsSkipMoney })
  })

  it("uses what the caller gives instead", () => {
    expect(restoredJobFields(skipped, { clientRate: 80, subcontractorRate: 50, cancellationFee: 25 })).toEqual(dropsSkipMoney)
  })

  it("leaves a one-off clean's rates alone: there is no schedule to recover them from", () => {
    expect(restoredJobFields({ ...skipped, schedule: null })).toEqual({ cancellationFee: null, ...dropsSkipMoney })
  })

  it("keeps a substitute's cut off the usual cleaner's month", () => {
    const substitute = { ...skipped, subcontractorId: "juan", schedule: { ...skipped.schedule!, subcontractorId: "ana" } }
    expect(restoredJobFields(substitute)).toEqual({ clientRate: 120, subcontractorRate: 70, cancellationFee: null, clientCredit: null })
  })
})
