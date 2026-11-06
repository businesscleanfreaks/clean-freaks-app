import { format } from "date-fns"
import { cleanerOwedForCancellation } from "./cancellation-fee"
import { flatMonthPay } from "./payment-obligations"
import { reducedFlatMonth } from "./pause-credit"

/** Add-on shape this ledger reads (a subset of AddOnService). */
export interface PayLedgerAddOn {
  vendorId?: string | null
  subcontractorId?: string | null
  subcontractorRate: number
}

/**
 * The job shape this ledger reads — a structural subset of the Prisma Job with
 * its location/client, schedule, and add-ons. Money fields are typed as `number`
 * on purpose: if they ever become Prisma `Decimal`, the call sites stop
 * compiling here instead of silently mis-summing payouts.
 */
export interface PayLedgerJob {
  id: string
  date: Date | string
  scheduleId: string | null
  subcontractorId?: string | null
  subcontractorRate: number
  subcontractorPaid: boolean
  /** COMPLETED | SCHEDULED | CANCELLED. Absent on older callers. */
  status?: string | null
  /** Gas fee charged for a late cancellation, passed through to the cleaner. */
  cancellationFee?: number | null
  location: {
    id: string
    name: string
    client: {
      id: string
      name: string
      cleanerPayType?: string | null
    }
  }
  schedule?: {
    subcontractorPayType?: string | null
    defaultSubcontractorRate?: number | null
  } | null
  addOnServices?: PayLedgerAddOn[]
  /**
   * The flat service this clean belongs to when a pause or a change made going
   * forward split its schedule (lib/flat-rate-groups.ts): the halves are one
   * month of pay. Defaults to the schedule.
   */
  payGroupId?: string | null
}

export interface PayLedgerOptions {
  /**
   * Flat months already paid, as "<pay group>:<yyyy-MM>". A month paid early
   * is settled: cleans that happen after the payment do not owe it again
   * (audit #7). It used to come back in full the moment a later clean passed.
   */
  settledMonths?: ReadonlySet<string>
  /**
   * A flat month's pause reduction, as "<pay group>:<yyyy-MM>" → amount off
   * the cleaner's month (lib/pause-money.ts).
   */
  pauseReductions?: ReadonlyMap<string, number>
}

/** The ledger's key for a clean: its pay group and month, or the clean itself. */
export function payLedgerKey(job: Pick<PayLedgerJob, "id" | "date" | "scheduleId" | "payGroupId"> & { location: { id: string; client: { id: string } } }): string {
  const monthKey = format(new Date(job.date), 'yyyy-MM')
  return job.scheduleId
    ? `${job.location.client.id}:${job.payGroupId ?? job.scheduleId}:${monthKey}`
    : `${job.location.client.id}:${job.location.id}:one-off:${job.id}`
}

export interface PayLedgerGroup {
  clientId: string
  clientName: string
  payType: 'FLAT_RATE' | 'PER_CLEAN'
  jobs: PayLedgerJob[]
  monthlyAmount?: number
  /** Total amount across all jobs (paid + unpaid) */
  totalAmount: number
  /** Amount still owed (unpaid only) — this is what the UI should display prominently */
  owedAmount: number
  paidCount: number
  unpaidCount: number
  month?: string
}

export interface PayLedgerResult {
  totalOwed: number
  groups: PayLedgerGroup[]
}

/**
 * An add-on credits the job's OWN cleaner only when nobody else performs it:
 * not an outside vendor (paid via the Vendors tab), and not a different in-house
 * cleaner (paid via that cleaner's own "add-ons performed" payables). An add-on
 * with no explicit performer, or one assigned back to the job's cleaner, counts.
 */
function addOnCreditsJobCleaner(a: PayLedgerAddOn, job: PayLedgerJob): boolean {
  return !a.vendorId && (!a.subcontractorId || a.subcontractorId === job.subcontractorId)
}

/**
 * A cancelled clean earns no rate — nobody cleaned — but the gas fee charged
 * to the client is passed to the cleaner in full. Add-ons did not happen
 * either, so they are not counted.
 */
function owedForJob(job: PayLedgerJob): number {
  if (job.status === 'CANCELLED') return cleanerOwedForCancellation(job.cancellationFee)
  let total = job.subcontractorRate || 0
  job.addOnServices?.forEach((a) => { if (addOnCreditsJobCleaner(a, job)) total += a.subcontractorRate || 0 })
  return total
}

/**
 * Centralized helper to calculate the total owed amount to a subcontractor
 * and build the corresponding frontend ledger display groups.
 * Ensures queue, profile, and dashboard always agree.
 *
 * IMPORTANT: Every group exposes both `totalAmount` (all jobs) and `owedAmount`
 * (unpaid only). The UI header and group rows should both display `owedAmount`
 * so the numbers always sum correctly.
 */
export function buildSubcontractorPayLedger(jobs: PayLedgerJob[], options: PayLedgerOptions = {}): PayLedgerResult {
  const jobsByClient = new Map<string, PayLedgerJob[]>()

  // Group jobs by pay group and month, or one-off
  jobs.forEach(job => {
    if (!job.location?.client) return
    const key = payLedgerKey(job)

    if (!jobsByClient.has(key)) jobsByClient.set(key, [])
    jobsByClient.get(key)!.push(job)
  })

  let totalOwed = 0
  const groups: PayLedgerGroup[] = []

  jobsByClient.forEach((groupJobs, key) => {
    if (groupJobs.length === 0) return

    const firstJob = groupJobs[0]
    const client = firstJob.location.client
    const schedule = firstJob.schedule
    const isRecurring = firstJob.scheduleId !== null
    
    // Core fallback logic
    let payType = 'PER_CLEAN'
    if (schedule?.subcontractorPayType) {
      payType = schedule.subcontractorPayType
    } else if (client?.cleanerPayType) {
      payType = client.cleanerPayType
    }

    const locationName = firstJob.location.name
    const clientDisplayName = locationName ? `${client.name} — ${locationName}` : client.name
    const paidCount = groupJobs.filter((j) => j.subcontractorPaid).length
    const unpaidCount = groupJobs.filter((j) => !j.subcontractorPaid).length

    if (payType === 'FLAT_RATE' && isRecurring) {
      // The month's pay from its cleans, each at the rate it was done at · the
      // same number the payment records (lib/payment-obligations.ts). This
      // used to prefer the schedule's CURRENT rate, so after a rate change
      // Payables showed one amount and the payment recorded another (audit #8).
      const monthKey = format(new Date(firstJob.date), 'yyyy-MM')
      const monthlyRate = reducedFlatMonth(
        flatMonthPay(groupJobs),
        options.pauseReductions?.get(`${firstJob.payGroupId ?? firstJob.scheduleId}:${monthKey}`),
      )
      const settled = options.settledMonths?.has(`${firstJob.payGroupId ?? firstJob.scheduleId}:${monthKey}`) ?? false

      // For flat rate: owed = monthlyRate if ANY jobs are unpaid, else 0
      // The monthly rate is earned by cleans that actually happened, so a month
      // holding nothing but cancellations owes the gas fees and no more. A month
      // already paid owes nothing more, whatever happened after the payment.
      const hasUnpaidClean = !settled && groupJobs.some((j) => !j.subcontractorPaid && j.status !== 'CANCELLED')
      let groupOwed = 0
      if (hasUnpaidClean) {
        groupOwed += monthlyRate
        groupJobs.forEach((job) => {
          if (!job.subcontractorPaid && job.status !== 'CANCELLED') {
            // Add-ons performed by an outside vendor OR a different in-house cleaner
            // are paid through them, not the schedule's cleaner.
            job.addOnServices?.forEach((a) => { if (addOnCreditsJobCleaner(a, job)) groupOwed += a.subcontractorRate })
          }
        })
      }
      groupJobs.forEach((job) => {
        if (!job.subcontractorPaid && job.status === 'CANCELLED') {
          groupOwed += cleanerOwedForCancellation(job.cancellationFee)
        }
      })
      totalOwed += groupOwed

      // Calculate total (all jobs) for reference
      let addOnTotal = 0
      groupJobs.forEach((job) => {
        if (job.status === 'CANCELLED') {
          addOnTotal += cleanerOwedForCancellation(job.cancellationFee)
          return
        }
        job.addOnServices?.forEach((a) => { if (addOnCreditsJobCleaner(a, job)) addOnTotal += a.subcontractorRate })
      })

      const monthDisplay = format(new Date(firstJob.date), 'MMMM yyyy')
      groups.push({
        clientId: key,
        clientName: clientDisplayName,
        payType: 'FLAT_RATE',
        jobs: groupJobs.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()),
        monthlyAmount: monthlyRate,
        totalAmount: monthlyRate + addOnTotal,
        owedAmount: groupOwed,
        paidCount,
        unpaidCount,
        month: monthDisplay,
      })
    } else {
      // PER_CLEAN or one-off
      let groupTotalAmount = 0
      let groupOwedAmount = 0

      groupJobs.forEach((job) => {
        // Add-ons performed by a vendor or a different in-house cleaner are paid
        // via them, not this cleaner; a cancelled clean pays only its gas fee.
        const jobTotal = owedForJob(job)

        groupTotalAmount += jobTotal
        if (!job.subcontractorPaid) {
          groupOwedAmount += jobTotal
        }
      })

      totalOwed += groupOwedAmount

      groups.push({
        clientId: key,
        clientName: clientDisplayName,
        payType: 'PER_CLEAN',
        jobs: groupJobs.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime()),
        totalAmount: groupTotalAmount,
        owedAmount: groupOwedAmount,
        paidCount,
        unpaidCount,
      })
    }
  })

  // Sort unpaid/partially unpaid groups first, then fully paid
  groups.sort((a, b) => {
    const aUnpaid = a.unpaidCount > 0
    const bUnpaid = b.unpaidCount > 0
    if (aUnpaid && !bUnpaid) return -1
    if (!aUnpaid && bUnpaid) return 1
    return b.owedAmount - a.owedAmount
  })

  return { totalOwed, groups }
}
