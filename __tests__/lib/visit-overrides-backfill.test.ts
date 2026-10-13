import { describe, it, expect } from "vitest"
import { excludedDays, inferOverrides } from "@/lib/visit-overrides-backfill"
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
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const thursdays = new Set(["2026-11-05", "2026-11-12", "2026-11-19"].map(d => noon(d).getTime()))
const visit = (changes: Partial<VisitFacts> = {}): VisitFacts => ({
  date: noon("2026-11-12"),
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
    expect(inferOverrides(visit(), schedule, thursdays)).toEqual({ overrides: [], stray: false })
  })

  it("finds a substitute, a vendor, its own time and its own prices", () => {
    expect(inferOverrides(visit({ subcontractorId: "ana" }), schedule, thursdays).overrides).toEqual(["cleaner"])
    expect(inferOverrides(visit({ subcontractorId: null, vendorId: "v1" }), schedule, thursdays).overrides).toEqual(["cleaner"])
    expect(inferOverrides(visit({ startTime: "14:00" }), schedule, thursdays).overrides).toEqual(["time"])
    expect(inferOverrides(visit({ clientRate: 180, subcontractorRate: 100 }), schedule, thursdays).overrides)
      .toEqual(["clientRate", "cleanerRate"])
  })

  it("treats a visit off the pattern as moved when the schedule shows the move", () => {
    // Moved from Thursday the 12th (excluded) to Friday the 13th.
    const moved = inferOverrides(visit({ date: noon("2026-11-13") }), schedule, thursdays, excludedDays('["2026-11-12"]'))
    expect(moved).toEqual({ overrides: ["date"], stray: false })
  })

  it("reports a visit off the pattern with no move behind it as a stray, not a one-off", () => {
    // Design Studio VOID: a Wednesday next to its Thursday, from an older app version.
    const stray = inferOverrides(visit({ date: noon("2026-11-11"), clientRate: 180 }), schedule, thursdays, [])
    expect(stray).toEqual({ overrides: [], stray: true })
  })
})
