import { describe, it, expect } from "vitest"
import { isFirstClean, isOneOffClean, isRailClean } from "@/lib/calendar-special"

const noon = (ymd: string) => `${ymd}T12:00:00.000Z`

describe("the special cleans rail", () => {
  it("lists a trial on a schedule, like The Beehive", () => {
    const night = { date: noon("2026-10-03"), status: "SCHEDULED", isTrial: true, scheduleId: "s1", schedule: { startDate: noon("2026-10-02"), cadenceAnchor: noon("2026-10-02") } }
    expect(isRailClean(night)).toBe(true)
    expect(isOneOffClean(night)).toBe(false) // no star
  })

  it("lists a new client's first clean, not the first clean of a later plan", () => {
    const first = { date: noon("2026-10-02"), status: "SCHEDULED", scheduleId: "s1", schedule: { startDate: noon("2026-10-02"), cadenceAnchor: null } }
    const afterPriceChange = { date: noon("2026-10-14"), status: "SCHEDULED", scheduleId: "s2", schedule: { startDate: noon("2026-10-14"), cadenceAnchor: noon("2026-01-30") } }
    expect(isFirstClean(first)).toBe(true)
    expect(isRailClean(first)).toBe(true)
    expect(isFirstClean(afterPriceChange)).toBe(false)
    expect(isRailClean(afterPriceChange)).toBe(false)
  })

  it("lists one-off jobs, but no skipped visit and no ordinary clean", () => {
    expect(isRailClean({ date: noon("2026-10-20"), status: "SCHEDULED", scheduleId: null })).toBe(true)
    expect(isRailClean({ date: noon("2026-10-20"), status: "CANCELLED", scheduleId: null })).toBe(false)
    expect(isRailClean({ date: noon("2026-10-09"), status: "CANCELLED", isTrial: true, scheduleId: "s1", schedule: { startDate: noon("2026-10-02") } })).toBe(false)
    expect(isRailClean({ date: noon("2026-10-20"), status: "SCHEDULED", isTrial: false, scheduleId: "s1", schedule: { startDate: noon("2026-09-01"), cadenceAnchor: noon("2026-09-01") } })).toBe(false)
  })
})
