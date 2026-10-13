import { describe, it, expect } from "vitest"
import { inferOverrides } from "@/lib/visit-overrides-backfill"
import type { ScheduleDefaults, VisitFacts } from "@/lib/visit-overrides"

const schedule: ScheduleDefaults = {
  subcontractorId: "maggie",
  timeType: "SPECIFIC",
  startTime: "09:00",
  startWindowBegin: null,
  startWindowEnd: null,
  defaultClientRate: 140,
  defaultSubcontractorRate: 90,
}
const wednesdays = new Set(["2026-11-04", "2026-11-11", "2026-11-18"].map(d => new Date(`${d}T12:00:00.000Z`).getTime()))
const visit = (changes: Partial<VisitFacts> = {}): VisitFacts => ({
  date: new Date("2026-11-11T12:00:00.000Z"),
  startTime: "09:00",
  startWindowBegin: null,
  startWindowEnd: null,
  subcontractorId: "maggie",
  vendorId: null,
  clientRate: 140,
  subcontractorRate: 90,
  ...changes,
})

describe("finding one-off changes made before they were recorded", () => {
  it("finds nothing on a visit that matches its schedule", () => {
    expect(inferOverrides(visit(), schedule, wednesdays)).toEqual([])
  })

  it("finds a move off the pattern", () => {
    expect(inferOverrides(visit({ date: new Date("2026-11-12T12:00:00.000Z") }), schedule, wednesdays)).toEqual(["date"])
  })

  it("finds a substitute, a vendor, its own time and its own prices", () => {
    expect(inferOverrides(visit({ subcontractorId: "ana" }), schedule, wednesdays)).toEqual(["cleaner"])
    expect(inferOverrides(visit({ subcontractorId: null, vendorId: "v1" }), schedule, wednesdays)).toEqual(["cleaner"])
    expect(inferOverrides(visit({ startTime: "14:00" }), schedule, wednesdays)).toEqual(["time"])
    expect(inferOverrides(visit({ clientRate: 180, subcontractorRate: 100 }), schedule, wednesdays)).toEqual(["clientRate", "cleanerRate"])
  })
})
