import { describe, it, expect } from "vitest"
import { followSchedule, overridesAfterEdit, type ScheduleDefaults, type VisitFacts } from "@/lib/visit-overrides"

const schedule: ScheduleDefaults = {
  subcontractorId: "maggie",
  timeType: "SPECIFIC",
  startTime: "09:00",
  startWindowBegin: null,
  startWindowEnd: null,
  defaultClientRate: 140,
  defaultSubcontractorRate: 90,
}

const visit: VisitFacts = {
  date: new Date("2026-11-06T12:00:00.000Z"),
  startTime: "09:00",
  startWindowBegin: null,
  startWindowEnd: null,
  subcontractorId: "maggie",
  vendorId: null,
  clientRate: 140,
  subcontractorRate: 90,
}

describe("which one-off changes a visit carries", () => {
  it("records a one-visit price (Hyena at $180)", () => {
    expect(overridesAfterEdit([], visit, { ...visit, clientRate: 180 }, schedule)).toEqual(["clientRate"])
  })

  it("records a substitute, a move and a new time", () => {
    const after = { ...visit, subcontractorId: "ana", date: new Date("2026-11-08T12:00:00.000Z"), startTime: "14:00" }
    expect(overridesAfterEdit([], visit, after, schedule)).toEqual(["date", "time", "cleaner"])
  })

  it("records a vendor taking the visit", () => {
    expect(overridesAfterEdit([], visit, { ...visit, subcontractorId: null, vendorId: "v1" }, schedule)).toEqual(["cleaner"])
  })

  it("keeps earlier one-offs when something else changes", () => {
    expect(overridesAfterEdit(["clientRate"], { ...visit, clientRate: 180 }, { ...visit, clientRate: 180, subcontractorId: "ana" }, schedule))
      .toEqual(["cleaner", "clientRate"])
  })

  it("follows the schedule again once a price is put back to normal", () => {
    expect(overridesAfterEdit(["clientRate"], { ...visit, clientRate: 180 }, visit, schedule)).toEqual([])
  })

  it("records nothing when a form re-sends the same values", () => {
    expect(overridesAfterEdit([], visit, { ...visit }, schedule)).toEqual([])
  })
})

describe("what a schedule edit writes onto a visit", () => {
  it("everything, for a visit nobody changed", () => {
    expect(followSchedule([], schedule)).toEqual({
      subcontractorId: "maggie",
      vendorId: null,
      clientRate: 140,
      subcontractorRate: 90,
      startTime: "09:00",
      startWindowBegin: null,
      startWindowEnd: null,
    })
  })

  it("leaves a one-visit price alone, but still updates the cleaner and time", () => {
    const data = followSchedule(["clientRate"], schedule)
    expect(data).not.toHaveProperty("clientRate")
    expect(data.subcontractorId).toBe("maggie")
    expect(data.startTime).toBe("09:00")
  })

  it("leaves a substitute alone", () => {
    const data = followSchedule(["cleaner"], schedule)
    expect(data).not.toHaveProperty("subcontractorId")
    expect(data).not.toHaveProperty("vendorId")
  })

  it("writes nothing onto a visit that overrides every fact", () => {
    expect(followSchedule(["date", "time", "cleaner", "clientRate", "cleanerRate"], schedule)).toEqual({})
  })
})
