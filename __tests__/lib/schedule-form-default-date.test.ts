import { describe, it, expect, afterEach, vi } from "vitest"
import { getDefaultStartDate, type ScheduleRecord } from "@/components/clients/schedule-form"

const plan = (startDate: string) => ({ startDate } as unknown as ScheduleRecord)

afterEach(() => {
  vi.useRealTimers()
})

describe("the date a change going forward opens on", () => {
  it("is the plan's first day when the plan starts later", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-19T18:00:00.000Z")) // Oct 19, 11 AM in Los Angeles
    expect(getDefaultStartDate("future", plan("2027-02-01T12:00:00.000Z"))).toBe("2027-02-01")
  })

  it("is today in Los Angeles for a plan already running, even in the evening", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-20T03:30:00.000Z")) // Oct 19, 8:30 PM in Los Angeles
    expect(getDefaultStartDate("future", plan("2026-03-01T12:00:00.000Z"))).toBe("2026-10-19")
  })

  it("never opens on a past date or before the plan starts", () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(new Date("2026-10-19T18:00:00.000Z"))
    expect(getDefaultStartDate("future", plan("2026-03-01T12:00:00.000Z"), "2026-10-01")).toBe("2026-10-19")
    expect(getDefaultStartDate("future", plan("2027-02-01T12:00:00.000Z"), "2026-12-01")).toBe("2027-02-01")
    expect(getDefaultStartDate("future", plan("2026-03-01T12:00:00.000Z"), "2026-11-05")).toBe("2026-11-05")
  })
})
