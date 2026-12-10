/**
 * A month's money for each client, from that month's visits.
 *
 * The one figure the Dashboard, the Clients list and the client profile all
 * show for a month. They used to work it out three ways · the list from an
 * "average month" of the schedule, the profile without add-ons and blank for
 * trials and pauses · so Everybody Gym read $5,155, $5,000 and $5,000 on three
 * screens (Josh, Oct 23). They now all read this.
 *
 * A past month counts what was done; the current month also counts what is
 * still scheduled. Skipped (cancelled) visits never count. How flat-rate work
 * and add-ons count is lib/dashboard-period.ts (periodTotalsByClient).
 */

import { isFlatSubstitute } from "./cleaner-pay"
import { endOfMonth, format, startOfMonth, startOfDay } from "date-fns"
import { prisma } from "./db"
import { businessNow } from "./business-time"
import { periodTotalsByClient, type PeriodJob, type PeriodTotals } from "./dashboard-period"
import { flatBillingGroups } from "./flat-rate-groups"
import { pauseMoneyFor, pauseMonth, type PauseMoney } from "./pause-money-db"

export interface MonthPeriod {
  periodStart: Date
  periodEnd: Date
  isPastMonth: boolean
}

/** A calendar month (0-based, as the Dashboard sends it), framed as the Dashboard frames it. */
export function monthPeriod(year: number, month: number, now: Date = businessNow()): MonthPeriod {
  const periodStart = startOfMonth(new Date(year, month, 1))
  const periodEnd = endOfMonth(new Date(year, month, 1))
  return { periodStart, periodEnd, isPastMonth: periodEnd < startOfDay(now) }
}

/** This month in Los Angeles. */
export function currentMonthPeriod(now: Date = businessNow()): MonthPeriod {
  return monthPeriod(now.getFullYear(), now.getMonth(), now)
}

export const monthVisitInclude = {
  location: { include: { client: true } },
  schedule: { include: { recurringAddOnServices: { where: { isRecurring: true as const } } } },
  addOnServices: true,
} as const

function visitsBetween(from: Date, to: Date, statuses: string[], clientIds?: readonly string[]) {
  return prisma.job.findMany({
    where: {
      date: { gte: from, lte: to },
      status: { in: statuses },
      ...(clientIds ? { location: { clientId: { in: [...clientIds] } } } : {}),
    },
    include: monthVisitInclude,
  })
}

/** The visits a month's figures are made of. */
export function monthVisits(period: MonthPeriod, clientIds?: readonly string[]) {
  return visitsBetween(
    period.periodStart,
    period.periodEnd,
    // A past scheduled clean happened unless cancelled (no nightly marking, week 3).
    ["COMPLETED", "SCHEDULED"],
    clientIds,
  )
}

type MonthVisit = Awaited<ReturnType<typeof monthVisits>>[number]

/**
 * The visits as the figures read them. Schedule intervals that are one
 * service · split by "change going forward" or a pause, on the same pay terms
 * · share a service id, so a flat month counts once (lib/flat-rate-groups).
 */
export function toPeriodJobs(visits: readonly MonthVisit[]): PeriodJob[] {
  const schedulesByService = new Map<string, Map<string, NonNullable<MonthVisit["schedule"]>>>()
  for (const v of visits) {
    if (!v.schedule) continue
    const key = `${v.locationId}|${v.schedule.clientPayType}|${v.schedule.subcontractorPayType}`
    const list = schedulesByService.get(key) ?? new Map()
    list.set(v.schedule.id, v.schedule)
    schedulesByService.set(key, list)
  }
  const serviceOf = new Map<string, string>()
  for (const list of schedulesByService.values()) {
    flatBillingGroups([...list.values()]).forEach((group, id) => serviceOf.set(id, group))
  }

  return visits.map(job => ({
    id: job.id,
    clientId: job.location.clientId,
    scheduleId: job.scheduleId,
    clientRate: job.clientRate,
    subcontractorRate: job.subcontractorRate,
    clientPayType: job.schedule?.clientPayType ?? null,
    subcontractorPayType: job.schedule?.subcontractorPayType ?? null,
    recurringAddOns: job.schedule?.recurringAddOnServices ?? [],
    recurringPerVisit: job.location.client.invoiceFrequency === "AFTER_EACH_CLEAN",
    jobAddOns: job.addOnServices,
    substitute: isFlatSubstitute(job),
    date: job.date,
    serviceId: job.scheduleId ? serviceOf.get(job.scheduleId) : undefined,
  }))
}

/** "yyyy-MM" of a month period. */
export const monthKeyOf = (period: MonthPeriod) => format(period.periodStart, "yyyy-MM")

/**
 * The month's figures with breaks and pauses on flat-rate services counted
 * as the invoice counts them (lib/pause-money.ts): the client's credit off the
 * revenue, the cleaner's reduction off the cost, and a month a break covered
 * whole (no visits) billed as chosen. Changes `totals` in place.
 */
export function withPauseMoney(
  totals: Map<string, PeriodTotals>,
  monthKey: string,
  money: PauseMoney,
): Map<string, PeriodTotals> {
  const round = (n: number) => Math.round(n * 100) / 100
  money.byClient.forEach((effect, key) => {
    const [clientId, month] = key.split(":")
    if (month !== monthKey) return
    const current = totals.get(clientId)
    const revenue = round((current?.revenue ?? 0) + effect.billedWithoutVisits - effect.clientCredit)
    if (!current && revenue === 0) return
    totals.set(clientId, {
      revenue: Math.max(0, revenue),
      cleanerCost: Math.max(0, round((current?.cleanerCost ?? 0) - effect.cleanerReduction + effect.cleanerAdded)),
      jobCount: current?.jobCount ?? 0,
    })
  })
  return totals
}

/** The break and pause money for these months (one query when there is none). */
export function pauseMoneyForPeriods(periods: readonly MonthPeriod[], clientIds?: readonly string[]) {
  return pauseMoneyFor(periods.map(p => pauseMonth(monthKeyOf(p))), clientIds ? { clientIds } : {})
}

/** Each client's figures for the month, keyed by client id. */
export async function monthTotalsByClient(
  period: MonthPeriod,
  clientIds?: readonly string[],
): Promise<Map<string, PeriodTotals>> {
  const [visits, money] = await Promise.all([monthVisits(period, clientIds), pauseMoneyForPeriods([period], clientIds)])
  return withPauseMoney(periodTotalsByClient(toPeriodJobs(visits)), monthKeyOf(period), money)
}

/**
 * Each client's money over the three full months before this one, each
 * counted the Dashboard's way. This was a 90-day sum of visit prices, and a
 * flat client's visits each carry the month's price, so Dordick read
 * $750,770 for about three months of $10,385 (Josh, Oct 27).
 */
export async function lastThreeMonthsByClient(
  now: Date = businessNow(),
  clientIds?: readonly string[],
): Promise<Map<string, number>> {
  const months = [3, 2, 1].map(back => monthPeriod(now.getFullYear(), now.getMonth() - back, now))
  // One query for the three months, then each month on its own: the Clients
  // list runs on one database connection per request.
  const visits = await visitsBetween(months[0].periodStart, months[2].periodEnd, ["COMPLETED", "SCHEDULED"], clientIds)
  const money = await pauseMoneyForPeriods(months, clientIds)
  const totals = new Map<string, number>()
  for (const m of months) {
    const inMonth = visits.filter(v => v.date >= m.periodStart && v.date <= m.periodEnd)
    withPauseMoney(periodTotalsByClient(toPeriodJobs(inMonth)), monthKeyOf(m), money).forEach((t, clientId) =>
      totals.set(clientId, Math.round(((totals.get(clientId) ?? 0) + t.revenue) * 100) / 100))
  }
  return totals
}
