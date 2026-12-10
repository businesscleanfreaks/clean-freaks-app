/**
 * What a past month actually earned, from the work that actually happened.
 *
 * The dashboard fetched a past month's completed jobs and then calculated the
 * period figures INSIDE a loop over `avgSchedules` · the schedules whose
 * lifecycle is "current" as of today. Anything the loop never visited was
 * fetched and silently dropped:
 *
 *   - work on a schedule that has since ended contributed nothing, so starting
 *     a new agreement in September zeroed out August's revenue;
 *   - a client with no active recurring schedule returned `null` before its
 *     one-off work was ever looked at, so one-off-only accounts vanished;
 *   - the client query and the job query both filter `isActive: true`, so
 *     deactivating an account erased its history from every past month.
 *
 * A past month is a fact. It must be computed from that month's jobs and the
 * rates those jobs carry, and must not move because something changed later.
 * Today's schedules are a separate question, answered separately.
 *
 * Pure: no Prisma, no clock.
 */

import { flatMonthPay } from "./payment-obligations"

/** A completed job in the period, with the rates it was actually done at. */
export interface PeriodJob {
  id: string
  clientId: string
  /** Null for one-off work. */
  scheduleId: string | null
  clientRate: number
  subcontractorRate: number
  /** How the CLIENT was billed for this schedule. Null means per clean. */
  clientPayType: string | null
  /** How the CLEANER was paid for this schedule. Null means per clean. */
  subcontractorPayType: string | null
  /** Recurring add-ons on the schedule, charged once for the month. */
  recurringAddOns: readonly { clientRate: number; subcontractorRate: number }[]
  /** Invoiced after each clean: the recurring add-ons are charged on every visit instead. */
  recurringPerVisit?: boolean
  /** Done by a substitute on a flat-paid service: paid per clean on top of the month (lib/cleaner-pay.ts). */
  substitute?: boolean
  /** Add-ons on this particular clean. */
  jobAddOns: readonly { clientRate: number; subcontractorRate: number }[]
  /** The service day. The latest clean's terms bill a flat month. */
  date?: Date
  /**
   * The service this schedule interval belongs to, when "change going forward"
   * or a pause split one service into several intervals (lib/flat-rate-groups).
   * Defaults to the schedule itself.
   */
  serviceId?: string
}

export interface PeriodTotals {
  revenue: number
  cleanerCost: number
  jobCount: number
}

const empty = (): PeriodTotals => ({ revenue: 0, cleanerCost: 0, jobCount: 0 })
const round = (n: number) => Math.round(n * 100) / 100

/** The rate most cleans carry; on a tie, the later clean's. */
function usualRate(rates: readonly number[]): number {
  const counts = new Map<number, number>()
  let best = rates[rates.length - 1] ?? 0
  for (const rate of rates) {
    const n = (counts.get(rate) ?? 0) + 1
    counts.set(rate, n)
    if (n >= (counts.get(best) ?? 0)) best = rate
  }
  return best
}

/**
 * The period figures for each client, keyed by client id.
 *
 * Flat-rate work counts its rate once per service for the month, however many
 * cleans happened; per-clean work counts every clean. One-off work is per job.
 * Grouping is by the SERVICE THE JOB WAS ON, taken from the job itself, so a
 * schedule that has since ended still contributes the month it worked, and a
 * service whose terms changed mid-month counts once, on the terms of its
 * latest clean (Josh's rule: the new price applies to the whole month). It
 * used to take the first job the database happened to return.
 */
export function periodTotalsByClient(jobs: readonly PeriodJob[]): Map<string, PeriodTotals> {
  const byClient = new Map<string, PeriodTotals>()
  const bySchedule = new Map<string, PeriodJob[]>()
  const oneOffs: PeriodJob[] = []

  for (const job of jobs) {
    if (job.scheduleId === null) {
      oneOffs.push(job)
      continue
    }
    const key = `${job.clientId}|${job.serviceId ?? job.scheduleId}`
    bySchedule.set(key, [...(bySchedule.get(key) ?? []), job])
  }

  const add = (clientId: string, revenue: number, cleanerCost: number, jobCount: number) => {
    const totals = byClient.get(clientId) ?? empty()
    totals.revenue = round(totals.revenue + revenue)
    totals.cleanerCost = round(totals.cleanerCost + cleanerCost)
    totals.jobCount += jobCount
    byClient.set(clientId, totals)
  }

  for (const group of bySchedule.values()) {
    // The terms in force at the end of the month: the schedule interval of the
    // latest clean, at the rate most of that interval's cleans carry, so one
    // substitute's pay or a one-visit price does not become the month's.
    const last = group.reduce((latest, j) =>
      j.date && latest.date && j.date.getTime() > latest.date.getTime() ? j : latest)
    const interval = group
      .filter(j => j.scheduleId === last.scheduleId)
      .sort((a, b) => (a.date?.getTime() ?? 0) - (b.date?.getTime() ?? 0))

    const revenue = last.clientPayType === "FLAT_RATE"
      ? usualRate(interval.map(j => j.clientRate))
      : group.reduce((sum, j) => sum + j.clientRate, 0)

    // A flat month's cleaner pay is what the payment records: the payment's
    // own rule (flatMonthPay, Josh's rule 13: after a change each clean counts
    // at the rate it was done at), over the whole service's month. The new
    // PRICE billing the whole month (above) is the client side only. A
    // substitute's cleans are paid per clean; the usual cleaner's cut for
    // them comes off with the break money (lib/pause-money-db.ts).
    const cleanerCost = last.subcontractorPayType === "FLAT_RATE"
      ? flatMonthPay(group.filter(j => !j.substitute).map(j => ({ subcontractorRate: j.subcontractorRate, status: "COMPLETED" }))) +
        group.filter(j => j.substitute).reduce((sum, j) => sum + j.subcontractorRate, 0)
      : group.reduce((sum, j) => sum + j.subcontractorRate, 0)

    // A recurring add-on is a monthly arrangement, so it counts once for the
    // month the schedule worked, not once per clean, unless the client is
    // invoiced after each clean: then it is on every visit's invoice.
    const times = last.recurringPerVisit ? group.length : 1
    const recurringRevenue = times * last.recurringAddOns.reduce((sum, a) => sum + a.clientRate, 0)
    const recurringCost = times * last.recurringAddOns.reduce((sum, a) => sum + a.subcontractorRate, 0)

    const jobAddOnRevenue = group.reduce(
      (sum, j) => sum + j.jobAddOns.reduce((s, a) => s + a.clientRate, 0), 0)
    const jobAddOnCost = group.reduce(
      (sum, j) => sum + j.jobAddOns.reduce((s, a) => s + a.subcontractorRate, 0), 0)

    add(
      last.clientId,
      revenue + recurringRevenue + jobAddOnRevenue,
      cleanerCost + recurringCost + jobAddOnCost,
      group.length,
    )
  }

  for (const job of oneOffs) {
    const revenue = job.clientRate + job.jobAddOns.reduce((s, a) => s + a.clientRate, 0)
    const cost = job.subcontractorRate + job.jobAddOns.reduce((s, a) => s + a.subcontractorRate, 0)
    add(job.clientId, revenue, cost, 1)
  }

  return byClient
}

/** The figures for one client, or zeroes when they did no work that month. */
export function totalsFor(
  byClient: ReadonlyMap<string, PeriodTotals>,
  clientId: string,
): PeriodTotals {
  return byClient.get(clientId) ?? empty()
}

/**
 * Whether a month's figures are recorded work or a forecast.
 *
 * The screen labelled every month "<month> actuals" and showed Net Profit under
 * it, including for months that had not happened yet · where the figures come
 * from projecting the schedule calendar and no completed job is read at all.
 * A forecast presented as realised profit is the part worth fixing; the
 * forecast itself is reasonable.
 */
export type PeriodBasis = "actual" | "projected"

export function periodBasis(isPastMonth: boolean): PeriodBasis {
  return isPastMonth ? "actual" : "projected"
}

/** The heading for the figures, matching what they actually are. */
export function periodHeading(monthLabel: string, basis: PeriodBasis): string {
  return basis === "actual" ? `${monthLabel} actuals` : `${monthLabel} forecast`
}
