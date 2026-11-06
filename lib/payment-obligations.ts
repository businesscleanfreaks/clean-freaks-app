/**
 * What a cleaner payment actually settles.
 *
 * The app recorded cleaner pay as a boolean on each job plus a line item on one
 * arbitrary job, and re-derived what a payment covered by inference. Three
 * separate defects came out of that single gap:
 *
 *  - A flat monthly rate was added once PER REQUEST, not once per month. Paying
 *    two jobs from the same month in two selections recorded the full monthly
 *    amount twice.
 *  - Two simultaneous requests both read the jobs as unpaid and both wrote a
 *    payment, because nothing claimed the obligation.
 *  - Undo was asymmetric. A flat-rate payment wrote ONE line item, on the first
 *    job, while marking every selected job paid. Undoing through any other job
 *    found no line item, so the job became unpaid while the payment still
 *    claimed to cover it; undoing through the first job removed the money while
 *    the other jobs stayed marked paid.
 *
 * The fix is to name the thing being settled. A flat-rate schedule owes one
 * amount for one month however many cleans happened, so the obligation is the
 * schedule-month. Per-clean and one-off work owes per visit, so the obligation
 * is the job. Each obligation carries a stable key, and the database holds that
 * key unique · which is what makes paying twice and racing impossible rather
 * than merely unlikely.
 *
 * Pure: no Prisma, no clock.
 */

import { cleanerOwedForCancellation } from "./cancellation-fee"
import { reducedFlatMonth } from "./pause-credit"

/** A job as the payment route reads it. */
export interface PayableJob {
  id: string
  date: Date | string
  scheduleId: string | null
  subcontractorRate: number
  /** How the CLEANER is paid for this work. */
  subcontractorPayType: string | null
  /** Add-ons on this job that this cleaner should be credited for. */
  addOnTotal: number
  /**
   * The flat service this clean belongs to (lib/flat-rate-groups.ts), when a
   * pause or a change made going forward split its schedule. The halves are
   * one month of pay, not two (audit #6). Defaults to the schedule.
   */
  payGroupId?: string | null
  /** COMPLETED | SCHEDULED | CANCELLED. */
  status?: string | null
  cancellationFee?: number | null
}

/**
 * What a flat month pays: each clean in it at its own rate, over the month's
 * cleans. With one rate all month that is simply the rate. When the rate
 * changed partway through, each clean counts at the rate it was done at ·
 * Josh's rule 13, the new rate from its effective date. Payables and the
 * payment both use this, so what is shown is what is recorded (audit #8).
 */
export function flatMonthPay(jobs: readonly Pick<PayableJob, "subcontractorRate" | "status">[]): number {
  const done = jobs.filter(job => job.status !== "CANCELLED")
  if (done.length === 0) return 0
  return round(done.reduce((sum, job) => sum + (job.subcontractorRate || 0), 0) / done.length)
}

/**
 * What a clean pays the cleaner on its own. A cancelled clean pays its
 * cancellation fee and nothing more · it was recorded at the full rate while
 * Payables showed the fee (audit #5).
 */
export function jobPay(job: Pick<PayableJob, "subcontractorRate" | "addOnTotal" | "status" | "cancellationFee">): number {
  if (job.status === "CANCELLED") return round(cleanerOwedForCancellation(job.cancellationFee))
  return round((job.subcontractorRate || 0) + job.addOnTotal)
}

/**
 * An add-on this cleaner performed on someone else's schedule or clean.
 *
 * It is owed to them per add-on, whoever owns the schedule, so it settles on
 * its own rather than riding on a clean. It used to ride on nothing at all ·
 * folded into the payment total with no line of its own.
 */
export interface PayableAddOn {
  id: string
  /** The add-on's own words, e.g. "Carpet shampoo". */
  description: string
  subcontractorRate: number
  /** The clean it was performed on, or when it was recorded. */
  date: Date | string
}

/** The money owed for one covered piece of work. One line per clean or add-on. */
export interface ObligationLine {
  jobId: string | null
  addOnServiceId: string | null
  amount: number
}

export interface PaymentObligation {
  /**
   * Stable identity of what is being settled. Unique in the database, so the
   * same obligation cannot be paid twice however the request is shaped.
   */
  key: string
  kind: "SCHEDULE_MONTH" | "JOB" | "ADDON"
  amount: number
  /** Every job this obligation covers · all of them get marked paid together. */
  jobIds: string[]
  /** Every performed add-on it covers. Empty unless this is an ADDON. */
  addOnServiceIds: string[]
  /**
   * The amount attributed to each covered clean, summing to `amount`.
   *
   * One row per clean, so a payment lists the work it paid for: the payment
   * history counts these to show "N cleans", and it showed "1 clean" for a
   * fifteen-visit month because only the first job got a row. In a flat month
   * the monthly rate sits on the first clean and the others carry only their
   * own add-ons, so some rows are $0 · that clean is covered by the month
   * rather than billed separately.
   */
  lines: ObligationLine[]
  /** "yyyy-MM", for reporting and the invoice gate. */
  period: string
  scheduleId: string | null
}

/** "yyyy-MM" in UTC, matching how job dates are stored (noon UTC). */
export function periodOf(date: Date | string): string {
  const d = date instanceof Date ? date : new Date(date)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`
}

/** The obligation key for a flat-rate schedule in a month. */
export function scheduleMonthKey(scheduleId: string, period: string): string {
  return `schedule:${scheduleId}:${period}`
}

/** The obligation key for a single clean. */
export function jobKey(jobId: string): string {
  return `job:${jobId}`
}

/** The obligation key for one performed add-on. */
export function addOnKey(addOnServiceId: string): string {
  return `addon:${addOnServiceId}`
}

const round = (n: number) => Math.round(n * 100) / 100

/**
 * Group jobs into the obligations a payment would settle.
 *
 * A flat-rate recurring schedule contributes its monthly rate ONCE per month,
 * plus any add-ons on the covered jobs. Everything else contributes per job.
 */
export function buildObligations(
  jobs: readonly PayableJob[],
  /** "<pay group>:<yyyy-MM>" → amount off a flat month for a pause (lib/pause-money.ts). */
  pauseReductions?: ReadonlyMap<string, number>,
): PaymentObligation[] {
  const byScheduleMonth = new Map<string, PayableJob[]>()
  const perJob: PayableJob[] = []

  for (const job of jobs) {
    const isFlatRecurring = job.scheduleId !== null && job.subcontractorPayType === "FLAT_RATE"
    if (!isFlatRecurring) {
      perJob.push(job)
      continue
    }
    const key = scheduleMonthKey(job.payGroupId ?? (job.scheduleId as string), periodOf(job.date))
    byScheduleMonth.set(key, [...(byScheduleMonth.get(key) ?? []), job])
  }

  const obligations: PaymentObligation[] = []

  for (const [key, group] of byScheduleMonth) {
    const ordered = [...group].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    const first = ordered[0]
    // The month once, however many cleans are selected · it rides on the first
    // clean that happened. Add-ons are extra work and are paid on top, per
    // clean; a cancelled clean in the month pays its fee.
    const month = reducedFlatMonth(
      flatMonthPay(ordered),
      pauseReductions?.get(`${first.payGroupId ?? first.scheduleId}:${periodOf(first.date)}`),
    )
    const carrier = ordered.find(job => job.status !== "CANCELLED")
    const lines = ordered.map(job => ({
      jobId: job.id,
      addOnServiceId: null,
      amount: job.status === "CANCELLED"
        ? jobPay(job)
        : round((job === carrier ? month : 0) + job.addOnTotal),
    }))
    obligations.push({
      key,
      kind: "SCHEDULE_MONTH",
      amount: totalOf(lines),
      jobIds: ordered.map(j => j.id),
      addOnServiceIds: [],
      lines,
      period: periodOf(first.date),
      scheduleId: first.payGroupId ?? first.scheduleId,
    })
  }

  for (const job of perJob) {
    const lines = [{
      jobId: job.id,
      addOnServiceId: null,
      amount: jobPay(job),
    }]
    obligations.push({
      key: jobKey(job.id),
      kind: "JOB",
      amount: totalOf(lines),
      jobIds: [job.id],
      addOnServiceIds: [],
      lines,
      period: periodOf(job.date),
      scheduleId: job.scheduleId,
    })
  }

  return obligations
}

const totalOf = (lines: readonly ObligationLine[]) =>
  round(lines.reduce((sum, l) => sum + l.amount, 0))

/**
 * One obligation per performed add-on.
 *
 * An add-on the cleaner performed on someone else's schedule is owed to them on
 * its own, so it gets its own key. Before this it was folded into the payment
 * total with no line and no obligation: nothing recorded it, undoing a clean on
 * the same payment took its money with it, and nothing ever unmarked it.
 */
export function buildAddOnObligations(addOns: readonly PayableAddOn[]): PaymentObligation[] {
  return addOns.map(addOn => {
    const lines = [{
      jobId: null,
      addOnServiceId: addOn.id,
      amount: round(addOn.subcontractorRate),
    }]
    return {
      key: addOnKey(addOn.id),
      kind: "ADDON" as const,
      amount: totalOf(lines),
      jobIds: [],
      addOnServiceIds: [addOn.id],
      lines,
      period: periodOf(addOn.date),
      scheduleId: null,
    }
  })
}

/** What the payment is worth in total. */
export function obligationsTotal(obligations: readonly PaymentObligation[]): number {
  return round(obligations.reduce((sum, o) => sum + o.amount, 0))
}

/** Every job the payment covers, so all of them are marked together. */
export function coveredJobIds(obligations: readonly PaymentObligation[]): string[] {
  return [...new Set(obligations.flatMap(o => o.jobIds))]
}

/** Every performed add-on the payment covers. */
export function coveredAddOnIds(obligations: readonly PaymentObligation[]): string[] {
  return [...new Set(obligations.flatMap(o => o.addOnServiceIds))]
}

/** One line item per covered clean, across every obligation in the payment. */
export function obligationLines(obligations: readonly PaymentObligation[]): ObligationLine[] {
  return obligations.flatMap(o => o.lines)
}

/**
 * The obligation keys a set of jobs belongs to, for reversing a payment.
 *
 * Undo works on obligations, not on the jobs the operator happened to click.
 * Unmarking one clean of a flat-rate month while leaving the payment in place
 * is what produced a job that was unpaid and paid at the same time.
 */
export function obligationKeysForJobs(jobs: readonly PayableJob[]): string[] {
  return [...new Set(buildObligations(jobs).map(o => o.key))]
}

/** The obligation keys a set of performed add-ons belongs to. */
export function obligationKeysForAddOns(addOnServiceIds: readonly string[]): string[] {
  return [...new Set(addOnServiceIds.map(addOnKey))]
}

/**
 * A payment line item, as undo needs to read it.
 *
 * The date and schedule are the line's OWN snapshot rather than the job's, so
 * this keeps working after the clean has been deleted · which is the whole
 * point of the snapshot. The route falls back to the job for rows written
 * before the snapshot existed.
 */
export interface CoverageLine {
  jobId: string | null
  addOnServiceId: string | null
  serviceDate: Date | string | null
  scheduleId: string | null
}

/**
 * Whether a payment line item belongs to an obligation being reversed.
 *
 * Undo names obligations, but the cleans to unmark live on the payment's line
 * items. A flat month claims every line of that payment on that schedule in
 * that month; a per-clean obligation claims exactly its own clean.
 */
export function lineBelongsToObligation(
  obligation: { kind: string; obligationKey: string; scheduleId: string | null; period: string },
  line: CoverageLine,
): boolean {
  if (obligation.kind === "ADDON") {
    return (
      line.addOnServiceId !== null &&
      obligation.obligationKey === addOnKey(line.addOnServiceId)
    )
  }
  if (obligation.kind === "JOB") {
    return line.jobId !== null && obligation.obligationKey === jobKey(line.jobId)
  }
  // A flat month claims the cleans of its schedule, never a performed add-on:
  // that add-on is its own obligation and settles separately.
  if (line.addOnServiceId !== null) return false
  if (line.serviceDate === null) return false
  return (
    line.scheduleId !== null &&
    line.scheduleId === obligation.scheduleId &&
    periodOf(line.serviceDate) === obligation.period
  )
}
