import { describe, it, expect } from "vitest"
import { endOfDay, startOfDay, startOfMonth } from "date-fns"
import { businessNow, businessToday, businessTodayKey } from "@/lib/business-time"

// Sign-off checklist: "Today" always means today in Los Angeles, including
// after 5 PM, when a UTC server has already moved on to tomorrow.

const nineAtNightOct15 = new Date("2026-10-16T04:00:00.000Z") // 9 PM PDT, Oct 15
const elevenAtNightOct31 = new Date("2026-11-01T06:00:00.000Z") // 11 PM PDT, Oct 31
const halfFourNewYearsEve = new Date("2027-01-01T00:30:00.000Z") // 4:30 PM PST, Dec 31

describe("today in Los Angeles", () => {
  it("is still today at 9 PM, when UTC is already tomorrow", () => {
    expect(businessTodayKey(nineAtNightOct15)).toBe("2026-10-15")
    expect(businessToday(nineAtNightOct15).toISOString()).toBe("2026-10-15T12:00:00.000Z")

    const now = businessNow(nineAtNightOct15)
    expect(now.getDate()).toBe(15)
    expect(now.getHours()).toBe(21)
    expect(startOfDay(now).getDate()).toBe(15)
  })

  it("is still October at 11 PM on the 31st", () => {
    const now = businessNow(elevenAtNightOct31)
    expect(now.getMonth()).toBe(9)
    expect(startOfMonth(now).getMonth()).toBe(9)
    expect(businessTodayKey(elevenAtNightOct31)).toBe("2026-10-31")
  })

  it("follows winter time too (4 PM is the cutover then)", () => {
    expect(businessTodayKey(halfFourNewYearsEve)).toBe("2026-12-31")
    expect(businessNow(halfFourNewYearsEve).getFullYear()).toBe(2026)
  })

  it("treats a visit stored for today as today, not the past", () => {
    // Service days are stored at noon UTC (lib/date-only.ts).
    const visitToday = new Date("2026-10-15T12:00:00.000Z")
    const visitTomorrow = new Date("2026-10-16T12:00:00.000Z")
    const now = businessNow(nineAtNightOct15)

    expect(visitToday >= startOfDay(now)).toBe(true)
    expect(visitToday <= endOfDay(now)).toBe(true)
    expect(visitTomorrow > endOfDay(now)).toBe(true)
  })
})
