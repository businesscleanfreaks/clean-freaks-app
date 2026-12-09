/**
 * The timezone the business runs in, and how to render a real moment in it.
 *
 * Two different things get called "a date" in this app and they need opposite
 * treatment:
 *
 *   - A SERVICE DAY · "the clean on the 10th". It has no time and no timezone.
 *     It must read as the 10th everywhere. lib/date-only.ts handles those, and
 *     the bug this addresses was date-only values being parsed as instants with
 *     `new Date("2026-06-10")` (UTC midnight) and then read back with local
 *     getters, which is the 9th anywhere behind UTC.
 *
 *   - A REAL MOMENT · "you marked this billed externally at 5pm". It is an
 *     instant, and which day it falls on depends on where you are standing.
 *     Those were rendered with `toLocaleDateString` and no timezone, so they
 *     came out in whatever zone the code happened to run in: the viewer's
 *     browser on the client, and UTC on a Vercel server. The same record could
 *     show two different days.
 *
 * The business is in Pacific time; that constant already existed inside
 * app/api/schedules/route.ts and is promoted here so everything agrees. Render
 * real moments in it explicitly, so the answer does not depend on where the
 * code runs or where the reader happens to be.
 */

export const BUSINESS_TIME_ZONE = "America/Los_Angeles"

/**
 * A real moment, as a day in the business's timezone.
 *
 * Use for timestamps the app recorded itself (when something was sent, billed,
 * confirmed). For a service day use lib/date-only.ts instead · running a
 * service day through here would reintroduce exactly the shift being fixed.
 */
export function formatBusinessDate(
  value: Date | string | null | undefined,
  options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" },
): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleDateString("en-US", { ...options, timeZone: BUSINESS_TIME_ZONE })
}

const wallClock = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
})

/**
 * Right now, as Los Angeles wall-clock time, for working out what day or month
 * it is in the business: "today", "this month", "is this visit in the past".
 *
 * The server runs on UTC, so `new Date()` with local getters, `startOfDay`,
 * `startOfMonth` and friends answered in UTC: from 5 PM in Los Angeles (4 PM
 * in winter) the app already thought it was tomorrow, and on the last evening
 * of a month, next month. The Date returned here has LOCAL fields that read as
 * Los Angeles time wherever the code runs, so those same helpers give the
 * business's answer.
 *
 * It is not the real instant. Never store it or send it as a timestamp
 * (createdAt, sentAt, a cron claim); use `new Date()` for those.
 */
export function businessNow(now: Date = new Date()): Date {
  const parts = wallClock.formatToParts(now)
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(p => p.type === type)?.value)
  return new Date(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
    now.getMilliseconds(),
  )
}

/**
 * Today in Los Angeles, in the form service days are stored in: that calendar
 * day at noon UTC (see lib/date-only.ts). Use it where the code would otherwise
 * write `utcDateOnly(new Date())`.
 */
export function businessToday(now: Date = new Date()): Date {
  const day = businessNow(now)
  return new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate(), 12, 0, 0))
}

/**
 * The last moment of today in Los Angeles, in businessNow's terms. A visit
 * (stored at noon of its day) dated on or before this has come due: it counts
 * from the start of its day, not from noon. Every pay screen and the payment
 * amount use this one cutoff, so they agree at every hour (Nov 17: the
 * Cleaners page and a cleaner's profile used the clock time instead, and from
 * midnight to noon left out a clean that To-do and the payment counted).
 */
export function endOfBusinessToday(now: Date = new Date()): Date {
  const end = businessNow(now)
  end.setHours(23, 59, 59, 999)
  return end
}

/** Today in Los Angeles as "yyyy-MM-dd". */
export function businessTodayKey(now: Date = new Date()): string {
  return businessDayKey(now) as string
}

/** "yyyy-MM-dd" for a real moment, in the business's timezone. */
export function businessDayKey(value: Date | string): string | null {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return null
  // en-CA gives ISO-ordered parts, which is what makes this sortable.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BUSINESS_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date)
}

/**
 * A clean counts as done unless it was cancelled, once its day has come in
 * Los Angeles. Nothing marks it "completed" overnight any more (week 3, Josh:
 * "a scheduled clean counts as happening unless you cancel or change it").
 */
export function hasHappened(visit: { status?: string | null; date?: Date | string | null }, now: Date = new Date()): boolean {
  if (!visit.date || visit.status === "CANCELLED" || visit.status === "SKIPPED") return false
  if (visit.status === "COMPLETED") return true // marked done by hand
  const day = typeof visit.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(visit.date) ? visit.date : businessDayKey(visit.date)
  return day !== null && day <= businessTodayKey(now)
}
