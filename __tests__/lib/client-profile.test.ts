import { describe, it, expect } from "vitest"
import {
  accessSavePayload,
  arrivalInfo,
  billingStatus,
  clockLabel,
  copyForCleaner,
  descriptorLine,
  headerFigures,
  monthMoneyFrom,
  rateText,
  readAccess,
  scheduleHeadline,
} from "@/lib/client-profile"
import { clientListDisplay, type ClientListFacts } from "@/lib/client-listing"

const day = (m: number, d: number, y = 2026) => new Date(Date.UTC(y, m - 1, d, 12, 0, 0))

describe("the schedule headline", () => {
  const s = (frequency: string, daysOfWeek: string | null = null, monthlyPattern: string | null = null) =>
    scheduleHeadline({ frequency, daysOfWeek, monthlyPattern, startDate: day(7, 9) })

  it("names whole days", () => {
    expect(s("WEEKLY", "[4]")).toBe("Weekly, Thursday")
    expect(s("BI_WEEKLY", "[1]")).toBe("Every 2 weeks, Monday")
    expect(s("WEEKLY", "[2,5]")).toBe("2x weekly, Tuesday & Friday")
    expect(s("WEEKLY", "[1,2,3,4,5]")).toBe("5x weekly, Monday–Friday")
    expect(s("WEEKLY", "[1,3,5]")).toBe("3x weekly, Monday, Wednesday, Friday")
  })

  it("calls every day of the week daily", () => {
    expect(s("WEEKLY", "[0,1,2,3,4,5,6]")).toBe("Daily")
  })

  it("names the start day when no days were saved", () => {
    // Jul 9 2026 is a Thursday.
    expect(s("EVERY_4_WEEKS", "[]")).toBe("Every 4 weeks, Thursday")
  })

  it("reads monthly patterns", () => {
    expect(s("2X_MONTHLY", null, '{"weekday":1,"weeks":[1,3]}')).toBe("Twice a month, 1st & 3rd Monday")
    expect(s("2X_MONTHLY", null, '{"type":"FIXED_DATES","dates":[7,21]}')).toBe("Twice a month, 7th & 21st")
    expect(s("MONTHLY")).toBe("Monthly, 9th")
  })
})

describe("arrival", () => {
  it("formats clock times", () => {
    expect(clockLabel("09:00")).toBe("9 AM")
    expect(clockLabel("13:30")).toBe("1:30 PM")
    expect(clockLabel("00:15")).toBe("12:15 AM")
    expect(clockLabel("9:00 AM")).toBe("9 AM")
  })

  it("tags a set time, a window, and anytime", () => {
    expect(arrivalInfo({ timeType: "SPECIFIC", startTime: "09:00" })).toMatchObject({ tag: "Set time", line: "Arrives at 9 AM" })
    expect(arrivalInfo({ timeType: "WINDOW", startWindowBegin: "08:00", startWindowEnd: "11:00" })).toMatchObject({ tag: "Window", line: "Anytime 8 AM – 11 AM" })
    // PINOK's overnight window.
    expect(arrivalInfo({ timeType: "WINDOW", startWindowBegin: "20:30", startWindowEnd: "08:30" })).toMatchObject({ tag: "Window", line: "Anytime 8:30 PM – 8:30 AM the next day" })
    expect(arrivalInfo({ timeType: "SPECIFIC" })).toMatchObject({ tag: "Flexible", line: "Anytime that day" })
  })
})

describe("rates", () => {
  it("says per month or per clean", () => {
    expect(rateText(2050, "FLAT_RATE")).toBe("$2,050/mo")
    expect(rateText(167.5, "PER_CLEAN")).toBe("$167.50/clean")
    expect(rateText(0, "PER_CLEAN")).toBe("–")
  })
})

describe("getting in", () => {
  it("keeps the free text and folds the old fields in, labelled", () => {
    const a = readAccess({ accessInfo: "Side door, code 4412", accessFields: { lockbox: "Key in box 12", notes: "Dog is friendly" } })
    expect(a.gettingIn).toBe("Side door, code 4412\nLockbox: Key in box 12")
    expect(a.notes).toBe("Dog is friendly")
  })

  it("is empty with nothing on file", () => {
    expect(readAccess({ accessInfo: null, accessFields: null })).toEqual({ gettingIn: "", notes: "" })
  })

  it("saves the folded text and drops the old fields", () => {
    expect(accessSavePayload({ gettingIn: " Side door\nLockbox: 12 ", notes: "" }))
      .toEqual({ accessInfo: "Side door\nLockbox: 12", accessFields: { notes: "" } })
  })

  it("copies where, how to get in, then notes", () => {
    expect(copyForCleaner("Main", "1 Main St", { gettingIn: "Code 4412", notes: "Alarm panel left" }))
      .toBe("Main, 1 Main St\nCode 4412\n\nAlarm panel left")
  })
})

const facts = (over: Partial<ClientListFacts> = {}): ClientListFacts => ({
  isActive: true, isTrial: false, pausedNow: false, hasRecurringSchedule: true, monthlyRecurring: 2050,
  pausedMonthly: 0, payType: "FLAT_RATE", rate: 2050, scheduleText: "1x Weekly: Thu", lastVisit: null,
  nextVisit: null, visitRate: null, lastThreeMonths: 0, hasAnyVisits: true, ...over,
})

describe("the header", () => {
  it("shows this month for a recurring client", () => {
    expect(headerFigures("recurring", facts(), monthMoneyFrom({ revenue: 2690, cleanerCost: 1510 })))
      .toMatchObject({ label: "This month", value: "$2,690", sub: "$1,180 margin, cleaners $1,510" })
  })

  it("shows this month for a trial and a paused client too", () => {
    // Josh, Oct 23: The Beehive (trial) and Natally (paused) showed no October
    // total while the Dashboard and the invoice had one.
    expect(headerFigures("trial", facts(), monthMoneyFrom({ revenue: 4375, cleanerCost: 3000 })))
      .toMatchObject({ label: "This month, trial", value: "$4,375" })
    expect(headerFigures("paused", facts({ pausedNow: true, pausedMonthly: 475 }), monthMoneyFrom({ revenue: 569, cleanerCost: 475 })))
      .toMatchObject({ label: "This month, paused", value: "$569" })
    expect(headerFigures("paused", facts({ pausedNow: true, pausedMonthly: 2050 }), monthMoneyFrom({ revenue: 0, cleanerCost: 0 })))
      .toMatchObject({ label: "Paused", value: "–", sub: "was $2,050/mo" })
    expect(headerFigures("paused", facts({ pausedNow: true, pausedMonthly: 1328, payType: "PER_CLEAN", rate: 569 }), monthMoneyFrom({ revenue: 0, cleanerCost: 0 })).sub)
      .toBe("was $569/clean")
  })

  it("reads a month of $0 cleans as $0, as the Clients list does", () => {
    // The Beehive's only November clean: a $0 trial night.
    expect(headerFigures("trial", facts(), monthMoneyFrom({ revenue: 0, cleanerCost: 0, jobCount: 1 })).value).toBe("$0")
    expect(clientListDisplay(facts({ isTrial: true }), new Date(Date.UTC(2026, 10, 3, 12)), { revenue: 0, cleanerCost: 0, jobCount: 1 }).money).toBe("$0")
    expect(headerFigures("trial", facts(), monthMoneyFrom({ revenue: 0, cleanerCost: 0, jobCount: 0 })).value).toBe("–")
  })

  it("never calls a flat client's visit price a per-clean price", () => {
    // Knox: a flat $1,045 a month showed as "$1,045/clean".
    const knox = facts({ hasRecurringSchedule: false, payType: "FLAT_RATE", visitRate: 1045, lastVisit: day(9, 21) })
    expect(headerFigures("asneeded", knox, monthMoneyFrom({ revenue: 0, cleanerCost: 0 })).sub).not.toContain("/clean")
    const perClean = facts({ hasRecurringSchedule: false, payType: "PER_CLEAN", visitRate: 169 })
    expect(headerFigures("asneeded", perClean, monthMoneyFrom({ revenue: 0, cleanerCost: 0 })).sub).toBe("$169/clean")
  })

  it("describes the client under its name", () => {
    expect(descriptorLine("recurring", facts(), 2, day(4, 1))).toBe("Monthly, 2 locations, Client since Apr 2026")
    expect(descriptorLine("inactive", facts({ hasAnyVisits: false }), 1, day(9, 24))).toBe("Not scheduled yet, 1 location, Added Sep 2026")
  })
})

describe("the billing card", () => {
  const inv = (status: string, over = {}) => ({
    id: status, invoiceNumber: "INV-1", status, totalAmount: 2050, dateCreated: day(9, 1), dateSent: day(9, 2), datePaid: null, ...over,
  })

  it("says what is owed before anything else", () => {
    expect(billingStatus("recurring", [inv("SENT")], "EMAIL")).toMatchObject({ value: "$2,050 due", sub: "INV-1 sent Sep 2" })
    expect(billingStatus("recurring", [inv("OVERDUE")], "EMAIL").value).toBe("$2,050 overdue")
  })

  it("a part-paid invoice shows what is still owed, as Who owes us does (Josh, Dec 9)", () => {
    const partPaid = inv("SENT", { paymentApplications: [{ amount: 500, fee: 0 }, { amount: 70, fee: 30 }] })
    expect(billingStatus("recurring", [partPaid], "EMAIL")).toMatchObject({ value: "$1,450 due", sub: "INV-1 sent Sep 2, $600 received" })
    expect(billingStatus("recurring", [partPaid, inv("OVERDUE", { invoiceNumber: "INV-2", dateSent: day(8, 2) })], "EMAIL"))
      .toMatchObject({ value: "$3,500 overdue", sub: "2 invoices open, oldest sent Aug 2, $600 received" })
  })

  it("is paid up only when nothing sent is unpaid", () => {
    expect(billingStatus("recurring", [inv("PAID", { datePaid: day(9, 10) })], "EMAIL"))
      .toMatchObject({ value: "Paid up", sub: "Last paid Sep 10" })
  })

  it("does not count drafts or voided invoices as owed, but says drafts are waiting", () => {
    expect(billingStatus("recurring", [inv("DRAFT"), inv("DRAFT"), inv("VOID")], "EMAIL"))
      .toMatchObject({ value: "Nothing sent yet", sub: "2 drafts waiting" })
    expect(billingStatus("recurring", [inv("VOID")], "EMAIL").value).toBe("No invoices yet")
  })
})
