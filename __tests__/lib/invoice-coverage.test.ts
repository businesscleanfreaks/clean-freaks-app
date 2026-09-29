import { describe, it, expect } from "vitest"
import { invoiceCoverage, type CoverageJob } from "@/lib/invoice-coverage"
import type { FlatInterval } from "@/lib/flat-rate-groups"

const day = (m: number, d: number) => new Date(Date.UTC(2026, m - 1, d, 12, 0, 0))

const interval = (id: string, over: Partial<FlatInterval> = {}): FlatInterval => ({
  id, startDate: day(1, 5), endDate: null, cadenceAnchor: day(1, 5), pauseFrom: null, pauseTo: null,
  frequency: "WEEKLY", daysOfWeek: "[2]", monthlyPattern: null, customDates: null, defaultClientRate: 400, ...over,
})

const flatJob = (scheduleId: string, date: Date): CoverageJob => ({
  scheduleId, date, schedule: { clientPayType: "FLAT_RATE", recurringAddOns: [] },
})
const perJob = (scheduleId: string, date: Date, addOns: string[] = []): CoverageJob => ({
  scheduleId, date, schedule: { clientPayType: "PER_CLEAN", recurringAddOns: addOns.map(description => ({ description })) },
})

describe("what an invoice covers", () => {
  it("covers a flat service's month once, however many cleans", () => {
    const s = interval("s1")
    const cover = invoiceCoverage(
      [flatJob("s1", day(9, 1)), flatJob("s1", day(9, 8)), flatJob("s1", day(9, 15))],
      new Map([["s1", [s]]]),
      ["Monthly Cleaning — HQ — Sep 1 – Sep 30, 2026"],
    )
    expect(cover).toEqual([{ scheduleId: "s1", month: "2026-09", kind: "FLAT_MONTH" }])
  })

  it("names the whole service when a change split the schedule", () => {
    const before = interval("old", { endDate: day(9, 14) })
    const after = interval("new", { startDate: day(9, 15), defaultClientRate: 450 })
    const flat = new Map([["old", [before, after]], ["new", [before, after]]])
    const cover = invoiceCoverage([flatJob("old", day(9, 8)), flatJob("new", day(9, 22))], flat, [])
    expect(cover).toEqual([{ scheduleId: "old", month: "2026-09", kind: "FLAT_MONTH" }])
  })

  it("covers a per-clean schedule's recurring add-ons only when their line is on the invoice", () => {
    const withLine = invoiceCoverage([perJob("p1", day(9, 1), ["Window wash"])], new Map(), ["Cleaning", "Window wash (recurring)"])
    expect(withLine).toEqual([{ scheduleId: "p1", month: "2026-09", kind: "RECURRING_ADD_ONS" }])
    // Taken off in review: still billable, so not covered.
    expect(invoiceCoverage([perJob("p1", day(9, 1), ["Window wash"])], new Map(), ["Cleaning"])).toEqual([])
  })

  it("covers nothing for one-off cleans or per-clean work without add-ons", () => {
    expect(invoiceCoverage([{ scheduleId: null, date: day(9, 3), schedule: null }, perJob("p1", day(9, 1))], new Map(), [])).toEqual([])
  })
})
