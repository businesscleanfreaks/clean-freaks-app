import { prisma } from '@/lib/db'
import { businessToday, businessTodayKey } from './business-time'
import { anchorAfterEdit } from './first-clean'
import { logger } from '@/lib/logger'
import { hasFinalInvoice } from '@/lib/invoice-status'
import {
  addUtcMonths,
  calculateScheduleDates,
  endOfUtcMonth,
  parseUtcDateOnly,
  startOfUtcMonth,
  utcDateOnly,
} from './schedule-dates'
import { removeJobsFromDraftInvoices } from './job-cancellation'
import { ONE_OFF_COUNTS, followSchedule, hasOneOffChange, overridesKey } from './visit-overrides'

// The generator lives in lib/schedule-dates.ts; these names stay importable
// from here for the routes and tests that already use them.
export { calculateScheduleDates, weeksBetweenUtc, type ScheduleDateParams } from './schedule-dates'

export interface RegenerationSummary {
  deletedCount: number
  updatedCount: number
  createdCount: number
  protectedCount: number
  skippedCount: number
  firstJobDate: string | null
  lastJobDate: string | null
}

export interface EnsureJobsForDateRangeSummary {
  schedulesChecked: number
  createdCount: number
  repairedCount: number
  skippedCount: number
}

function getScheduleJobTimeFields(schedule: {
  timeType?: string | null
  startTime?: string | null
  startWindowBegin?: string | null
  startWindowEnd?: string | null
}) {
  if (schedule.timeType === 'WINDOW' && schedule.startWindowBegin) {
    return {
      startTime: null,
      startWindowBegin: schedule.startWindowBegin,
      startWindowEnd: schedule.startWindowEnd ?? null,
    }
  }

  if (schedule.timeType === 'SPECIFIC' && schedule.startTime) {
    return {
      startTime: schedule.startTime,
      startWindowBegin: null,
      startWindowEnd: null,
    }
  }

  return {
    startTime: null,
    startWindowBegin: null,
    startWindowEnd: null,
  }
}

function hasJobTime(job: { startTime?: string | null; startWindowBegin?: string | null }) {
  return Boolean(job.startTime || job.startWindowBegin)
}

function hasScheduleTime(schedule: {
  timeType?: string | null
  startTime?: string | null
  startWindowBegin?: string | null
}) {
  return Boolean(
    (schedule.timeType === 'SPECIFIC' && schedule.startTime) ||
    (schedule.timeType === 'WINDOW' && schedule.startWindowBegin)
  )
}

function dateMatchesSchedulePatternIgnoringStart(schedule: {
  frequency: string
  daysOfWeek?: string | null
}, date: Date) {
  const weeklyFrequencies = new Set(['WEEKLY', 'BI_WEEKLY', 'EVERY_3_WEEKS', 'EVERY_4_WEEKS', 'EVERY_6_WEEKS'])
  if (!weeklyFrequencies.has(schedule.frequency)) return false
  if (!schedule.daysOfWeek) return false
  try {
    const daysOfWeek = JSON.parse(schedule.daysOfWeek) as number[]
    return daysOfWeek.includes(date.getUTCDay())
  } catch {
    return false
  }
}

export interface ReconciliationSchedule {
  id: string
  /** Original series anchor for every-N-weeks parity; null means startDate. */
  cadenceAnchor?: Date | string | null
  locationId: string
  subcontractorId: string | null
  frequency: string
  daysOfWeek: string | null
  monthlyPattern: string | null
  customDates: string | null
  excludedDates: string | null
  startDate: Date
  endDate: Date | null
  defaultClientRate: number
  defaultSubcontractorRate: number
  timeType?: string | null
  startTime?: string | null
  startWindowBegin?: string | null
  startWindowEnd?: string | null
  location?: { client?: { startDate?: Date | null } | null } | null
}

export interface ReconciliationJob {
  id: string
  date: Date
  startTime?: string | null
  startWindowBegin?: string | null
  /** SCHEDULED | COMPLETED | CANCELLED. A cancelled clean is a record, not a plan. */
  status?: string | null
  /** The cleaner has been paid for this clean. */
  subcontractorPaid?: boolean | null
  vendorPaid?: boolean | null
}

export interface JobReconciliationPlan {
  toCreate: Array<{
    locationId: string
    subcontractorId: string | null
    scheduleId: string
    date: Date
    startTime: string | null
    startWindowBegin: string | null
    startWindowEnd: string | null
    clientRate: number
    subcontractorRate: number
  }>
  toRepair: Array<{
    ids: string[]
    /** Times only. Rates and the assigned cleaner are never repaired: see the
     *  filter in planScheduleJobReconciliation for why. */
    data: {
      startTime: string | null
      startWindowBegin: string | null
      startWindowEnd: string | null
    }
  }>
  skippedCount: number
}

/**
 * Pure planner for read-path reconciliation. Decides which cleans to CREATE
 * (missing pattern dates) and which to REPAIR (back-fill a schedule's time on
 * timeless jobs). It is deliberately ADDITIVE-ONLY: it never removes a job.
 *
 * Off-pattern cleans — including ones a user legitimately added as an extra —
 * are left untouched (the invoice review surfaces them as "extra cleans" for a
 * human to keep or cancel). Stale removal belongs to regenerateJobsForSchedule
 * at schedule-change time, where the old vs new pattern is actually known.
 */
export function planScheduleJobReconciliation(
  schedules: ReconciliationSchedule[],
  jobsBySchedule: ReadonlyMap<string, ReconciliationJob[]>,
  rangeStart: Date,
  rangeEnd: Date,
  /** Jobs already on a sent or paid invoice · never repaired underneath one. */
  finalInvoicedJobIds: ReadonlySet<string> = new Set(),
): JobReconciliationPlan {
  const toCreate: JobReconciliationPlan['toCreate'] = []
  const toRepair: JobReconciliationPlan['toRepair'] = []
  let skippedCount = 0

  for (const schedule of schedules) {
    // A schedule's cleans start on its own start date, never earlier (Josh's
    // rule 1, 2026-09-28). This used to back-fill a location's earliest
    // schedule from the CLIENT's start date. After a pause or a change made
    // going forward, the newest interval could become that "earliest" one
    // (the older interval having ended), and months of cleans nobody had
    // scheduled appeared in the past · 52 of them in the live data, and a
    // doubled flat-rate month (audit #9, #10).
    const effectiveStartDate = utcDateOnly(new Date(schedule.startDate))
    // Nor before the weeks it is on were picked. Moving a running
    // every-two-weeks client to the other week ("Which week is this client
    // on?") sets the anchor to its first clean on the new weeks: the cleans
    // before that, on the old weeks, are the history, and filling the past in
    // on the new weeks added cleans that never happened (Nov 17 test round:
    // four extra past cleans for Interior Doors Co. the moment October was
    // looked at, each about to be marked done, billed and paid).
    const anchorDay = schedule.cadenceAnchor ? utcDateOnly(new Date(schedule.cadenceAnchor)) : null
    const fillFrom = anchorDay && anchorDay > effectiveStartDate ? anchorDay : effectiveStartDate

    const candidateDates = calculateScheduleDates({
      frequency: schedule.frequency,
      cadenceAnchor: schedule.cadenceAnchor ?? null,
      startDate: effectiveStartDate,
      daysOfWeek: schedule.daysOfWeek,
      monthlyPattern: schedule.monthlyPattern,
      customDates: schedule.customDates,
      excludedDates: schedule.excludedDates,
      endDate: schedule.endDate,
    }, rangeEnd).filter((date) => date >= rangeStart && date >= fillFrom && date <= rangeEnd)

    if (candidateDates.length === 0) continue

    const scheduleJobs = jobsBySchedule.get(schedule.id) ?? []
    const existingByTime = new Map(scheduleJobs.map((job) => [job.date.getTime(), job]))
    const timeFields = getScheduleJobTimeFields(schedule)

    if (hasScheduleTime(schedule)) {
      // Repair the TIME and nothing else.
      //
      // This also reset subcontractorId, clientRate and subcontractorRate to
      // the schedule's defaults · on a job selected only for having no time.
      // The two have nothing to do with each other, and because reconciliation
      // runs on ordinary READS (calendar, invoices, dashboard, payables),
      // simply opening a page rewrote the cleaner and both rates on any job
      // that happened to be missing a start time. A rate agreed for one clean,
      // or a cleaner swapped for one visit, was silently undone by looking at
      // the calendar.
      //
      // Excluded as well: work already paid for, and cancelled cleans. Those
      // are records of what happened, and the routes that change them refuse
      // to when money is attached · a read path must not do what the write
      // path forbids.
      const repairableIds = scheduleJobs
        .filter((job) =>
          !hasJobTime(job) &&
          !finalInvoicedJobIds.has(job.id) &&
          !job.subcontractorPaid &&
          !job.vendorPaid &&
          job.status !== 'CANCELLED',
        )
        .map((job) => job.id)
      if (repairableIds.length > 0) {
        toRepair.push({ ids: repairableIds, data: { ...timeFields } })
      }
    }

    for (const date of candidateDates) {
      if (existingByTime.has(date.getTime())) {
        skippedCount++
        continue
      }
      toCreate.push({
        locationId: schedule.locationId,
        subcontractorId: schedule.subcontractorId,
        scheduleId: schedule.id,
        date,
        ...timeFields,
        clientRate: schedule.defaultClientRate,
        subcontractorRate: schedule.defaultSubcontractorRate,
      })
    }
  }

  return { toCreate, toRepair, skippedCount }
}

export async function ensureJobsForDateRange({
  startDate,
  endDate,
}: {
  startDate: Date
  endDate: Date
}): Promise<EnsureJobsForDateRangeSummary> {
  const rangeStart = utcDateOnly(startDate)
  const rangeEnd = utcDateOnly(endDate)

  const [schedules, existingJobs, finalInvoicedJobs] = await Promise.all([
    prisma.schedule.findMany({
      where: {
        isActive: true,
        AND: [
          {
            OR: [
              { startDate: { lte: rangeEnd } },
              { location: { client: { startDate: { lte: rangeEnd } } } },
            ],
          },
          {
            OR: [
              { endDate: null },
              { endDate: { gte: rangeStart } },
            ],
          },
        ],
      },
      include: {
        location: {
          select: {
            id: true,
            clientId: true,
            client: {
              select: {
                startDate: true,
              },
            },
          },
        },
      },
    }),
    prisma.job.findMany({
      where: {
        scheduleId: { not: null },
        date: { gte: rangeStart, lte: rangeEnd },
      },
      select: {
        id: true,
        scheduleId: true,
        date: true,
        startTime: true,
        startWindowBegin: true,
        startWindowEnd: true,
        status: true,
        subcontractorPaid: true,
        vendorPaid: true,
      },
    }),
    // Which of those jobs are already on a sent or paid invoice. Fetched as a
    // flat id list rather than hydrating invoiceLineItems -> invoice for every
    // job in the range: the planner only needs the yes/no, and the nested
    // version made this the slowest read on the invoice workspace.
    prisma.job.findMany({
      where: {
        scheduleId: { not: null },
        date: { gte: rangeStart, lte: rangeEnd },
        invoiceLineItems: { some: { invoice: { status: { in: ['SENT', 'PAID'] } } } },
      },
      select: { id: true },
    }),
  ])

  const finalInvoicedJobIds = new Set(finalInvoicedJobs.map((j) => j.id))

  const jobsBySchedule = new Map<string, typeof existingJobs>()
  for (const job of existingJobs) {
    if (!job.scheduleId) continue
    const jobs = jobsBySchedule.get(job.scheduleId) ?? []
    jobs.push(job)
    jobsBySchedule.set(job.scheduleId, jobs)
  }

  const { toCreate, toRepair, skippedCount: existingSkipped } = planScheduleJobReconciliation(
    schedules,
    jobsBySchedule,
    rangeStart,
    rangeEnd,
    finalInvoicedJobIds,
  )

  let repairedCount = 0
  for (const repair of toRepair) {
    const updated = await prisma.job.updateMany({
      where: { id: { in: repair.ids } },
      data: repair.data,
    })
    repairedCount += updated.count
  }

  let createdCount = 0
  let skippedCount = existingSkipped
  if (toCreate.length > 0) {
    const result = await prisma.job.createMany({
      data: toCreate,
      skipDuplicates: true,
    })
    createdCount = result.count
    skippedCount += toCreate.length - result.count
  }

  if (createdCount || repairedCount) {
    logger.info('[ensureJobsForDateRange] Ensured jobs (additive-only)', {
      rangeStart: rangeStart.toISOString().split('T')[0],
      rangeEnd: rangeEnd.toISOString().split('T')[0],
      schedulesChecked: schedules.length,
      createdCount,
      repairedCount,
      skippedCount,
    })
  }

  return {
    schedulesChecked: schedules.length,
    createdCount,
    repairedCount,
    skippedCount,
  }
}

/**
 * Preview what would happen if a schedule were regenerated.
 * Returns counts without making any changes.
 */
export async function previewScheduleChanges(
  scheduleId: string,
  updates?: Record<string, unknown>
): Promise<RegenerationSummary> {
  const schedule = await prisma.schedule.findUnique({
    where: { id: scheduleId },
    include: { location: { include: { client: true } } },
  })

  if (!schedule) {
    return { deletedCount: 0, updatedCount: 0, createdCount: 0, protectedCount: 0, skippedCount: 0, firstJobDate: null, lastJobDate: null }
  }

  // Merge updates with current schedule to simulate the change
  const merged = { ...schedule, ...updates }
  const now = businessToday()
  const startDate = utcDateOnly(new Date(merged.startDate))

  // Count protected jobs. Only SENT/PAID invoices and recorded cleaner payments
  // freeze a clean — a DRAFT invoice does not (a schedule change rebuilds it).
  const totalProtected = await prisma.job.count({
    where: {
      scheduleId,
      OR: [
        { subcontractorPaid: true },
        { status: 'CANCELLED' },
        { invoiceLineItems: { some: { invoice: { status: { in: ['SENT', 'PAID'] } } } } },
      ],
    },
  })

  // Count jobs that would be deleted (past pre-start + future scheduled)
  const pastDeleteCount = await prisma.job.count({
    where: {
      scheduleId,
      date: { lt: startDate },
      invoiced: false,
      subcontractorPaid: false,
      status: { not: 'CANCELLED' },
    },
  })

  const futureDeleteCount = await prisma.job.count({
    where: {
      scheduleId,
      date: { gte: now },
      status: 'SCHEDULED',
      invoiced: false,
      subcontractorPaid: false,
    },
  })

  // Count future jobs that would be updated (subcontractor/rate change)
  const updateCount = await prisma.job.count({
    where: {
      scheduleId,
      subcontractorPaid: false,
      invoiced: false,
      date: { gte: now },
      status: { not: 'CANCELLED' },
    },
  })

  // Calculate what dates the new schedule would generate
  const candidateDates = calculateScheduleDates({
    frequency: String(merged.frequency),
    startDate: new Date(merged.startDate),
    // The weeks count from the series' first clean, as the rebuild counts
    // them; the preview counted from the start date, so a split
    // every-two-weeks schedule previewed on the wrong weeks.
    cadenceAnchor: anchorAfterEdit(
      { startDate: new Date(schedule.startDate), cadenceAnchor: schedule.cadenceAnchor ? new Date(schedule.cadenceAnchor) : null },
      updates as { startDate?: Date | string | null; cadenceAnchor?: Date | string | null },
      businessTodayKey(),
    ),
    daysOfWeek: merged.daysOfWeek ?? null,
    monthlyPattern: merged.monthlyPattern ?? null,
    customDates: merged.customDates ?? null,
    excludedDates: merged.excludedDates ?? null,
    endDate: merged.endDate ?? null,
  })

  // Check which dates already have jobs at this location
  let skippedCount = 0
  let createdCount = 0

  if (candidateDates.length > 0) {
    const existingJobs = await prisma.job.findMany({
      where: {
        locationId: schedule.locationId,
        date: { in: candidateDates },
        status: { not: 'CANCELLED' },
      },
      select: { date: true },
    })
    const existingDates = new Set(existingJobs.map(j => j.date.getTime()))

    for (const date of candidateDates) {
      if (existingDates.has(date.getTime())) {
        skippedCount++
      } else {
        createdCount++
      }
    }
  }

  // Date range
  const futureDates = candidateDates.filter(d => d >= now).sort((a, b) => a.getTime() - b.getTime())
  const firstJobDate = futureDates.length > 0 ? futureDates[0].toISOString().split('T')[0] : null
  const lastJobDate = futureDates.length > 0 ? futureDates[futureDates.length - 1].toISOString().split('T')[0] : null

  return {
    deletedCount: pastDeleteCount + futureDeleteCount,
    updatedCount: Math.max(0, updateCount - futureDeleteCount), // don't double-count deleted ones
    createdCount,
    protectedCount: totalProtected,
    skippedCount,
    firstJobDate,
    lastJobDate,
  }
}

/**
 * The earliest date a schedule edit is allowed to rewrite.
 *
 * An ordinary edit · changing the time, the cleaner, a rate · must affect today
 * forward and leave history alone. The schedule route used to pass the
 * schedule's own `startDate` here, which made `now` months in the past and let
 * the rebuild below delete and recreate every unbilled clean since the account
 * opened, losing rescheduled dates, per-job overrides, notes and add-ons.
 *
 * A schedule that has not started yet still begins at its start date; there is
 * no history in front of it to protect.
 */
export function regenerationStartDate(
  scheduleStartDate: Date,
  today: Date = businessToday(),
  explicitEffectiveDate?: Date,
): Date {
  const start = utcDateOnly(scheduleStartDate)
  const now = utcDateOnly(today)
  // Never before today, whoever asks. A caller passing a past effective date
  // is how this went wrong in the first place, so the floor is enforced here
  // rather than trusted to every call site.
  const floor = now > start ? now : start
  if (!explicitEffectiveDate) return floor
  const explicit = utcDateOnly(explicitEffectiveDate)
  return explicit > floor ? explicit : floor
}

export async function regenerateJobsForSchedule(
  scheduleId: string,
  options?: { effectiveDate?: Date; rebuildDraftInvoicedJobs?: boolean }
): Promise<RegenerationSummary> {
  const schedule = await prisma.schedule.findUnique({
    where: { id: scheduleId },
    include: {
      location: {
        include: { client: true },
      },
    },
  })

  const emptySummary: RegenerationSummary = {
    deletedCount: 0, updatedCount: 0, createdCount: 0,
    protectedCount: 0, skippedCount: 0,
    firstJobDate: null, lastJobDate: null,
  }

  if (!schedule) {
    logger.debug(`[regenerateJobs] Schedule ${scheduleId} not found`)
    return emptySummary
  }

  // A stopped schedule keeps its history and loses its future. It used to
  // return here with nothing done, so "Stop this schedule" left every future
  // clean on the calendar, and the nightly job then marked them completed ·
  // billable and payable work for a service that had ended (audit #12).
  if (!schedule.isActive) {
    const fromToday = businessToday()
    return prisma.$transaction(async (tx) => {
      const future = await tx.job.findMany({
        where: { scheduleId, date: { gte: fromToday }, status: 'SCHEDULED', subcontractorPaid: false, vendorPaid: false },
        select: { id: true, invoiceLineItems: { select: { invoice: { select: { status: true } } } } },
      })
      // Work on a sent or paid invoice is a record of what was billed: kept.
      const removable = future
        .filter(job => !job.invoiceLineItems.some(li => li.invoice.status !== 'DRAFT' && li.invoice.status !== 'VOID'))
        .map(job => job.id)
      await removeJobsFromDraftInvoices(tx, removable)
      const deleted = await tx.job.deleteMany({ where: { id: { in: removable } } })
      return { ...emptySummary, deletedCount: deleted.count, protectedCount: future.length - removable.length }
    }, { maxWait: 10000, timeout: 30000 })
  }

  // Never earlier than today: an edit rewrites the future, not the books.
  const now = regenerationStartDate(new Date(schedule.startDate), businessToday(), options?.effectiveDate)
  // On an explicit schedule change, this month's cleans must rebuild even if a
  // DRAFT invoice was auto-generated for them (which marks them `invoiced`). The
  // nightly cron leaves this false so it never churns draft-attached cleans.
  const rebuildDraftInvoicedJobs = options?.rebuildDraftInvoicedJobs ?? false

  // Wrap all delete/update/create operations in a transaction so a crash
  // mid-way doesn't leave the schedule in a broken state
  const summary = await prisma.$transaction(async (tx) => {
    if (rebuildDraftInvoicedJobs) {
      // SENT/PAID cleans are frozen forever — collect them so we never un-freeze.
      const sentPaidJobIds = (await tx.invoiceLineItem.findMany({
        where: { job: { scheduleId }, invoice: { status: { in: ['SENT', 'PAID'] } } },
        select: { jobId: true },
      })).map((li) => li.jobId).filter((x): x is string => !!x)

      // Cleans this edit will rebuild come off any DRAFT invoice first: just
      // those lines, and the draft is re-totalled. This used to delete the
      // whole draft, so one schedule's edit threw away every other line on it
      // · another location's cleans, add-ons, fees · and left that work marked
      // invoiced with no invoice behind it (audit #2).
      const draftLineJobIds = Array.from(new Set(
        (await tx.invoiceLineItem.findMany({
          where: {
            job: { scheduleId, date: { gte: now }, subcontractorPaid: false },
            invoice: { status: 'DRAFT' },
            ...(sentPaidJobIds.length > 0 ? { jobId: { notIn: sentPaidJobIds } } : {}),
          },
          select: { jobId: true },
        })).map((li) => li.jobId).filter((x): x is string => !!x)
      ))
      await removeJobsFromDraftInvoices(tx, draftLineJobIds)
      await tx.job.updateMany({
        where: {
          scheduleId,
          date: { gte: now },
          invoiced: true,
          subcontractorPaid: false,
          ...(sentPaidJobIds.length > 0 ? { id: { notIn: sentPaidJobIds } } : {}),
        },
        data: { invoiced: false },
      })
    }

    const protectedJobs = await tx.job.findMany({
      where: {
        scheduleId,
        OR: [{ invoiced: true }, { subcontractorPaid: true }, { status: 'CANCELLED' }],
      },
      include: {
        invoiceLineItems: {
          include: { invoice: { select: { id: true, status: true } } },
        },
      },
    })

    const jobsInDraftInvoices = await tx.job.findMany({
      where: {
        scheduleId,
        invoiceLineItems: { some: { invoice: { status: 'DRAFT' } } },
      },
      select: { id: true },
    })

    const protectedJobIds = new Set([
      ...protectedJobs.map(j => j.id),
      ...jobsInDraftInvoices.map(j => j.id),
    ])

    const protectedCount = protectedJobIds.size
    logger.debug(`[regenerateJobs] Found ${protectedCount} protected jobs for schedule ${scheduleId}`)

    // Nothing dated before today is deleted by an edit. This used to delete
    // every clean before the schedule's start date that was not invoiced or
    // paid · history, with its notes and one-off rates, gone on saving the
    // form (audit #13). A clean that should not exist is corrected on its own,
    // never swept away by a schedule edit.
    const editableStatuses = rebuildDraftInvoicedJobs
      ? ['SCHEDULED', 'COMPLETED', 'CANCELLED']
      : ['SCHEDULED', 'CANCELLED']

    // Calculate candidate dates using the shared helper
    const candidateDates = calculateScheduleDates({
      frequency: schedule.frequency,
      cadenceAnchor: schedule.cadenceAnchor ?? null,
      startDate: new Date(schedule.startDate),
      daysOfWeek: schedule.daysOfWeek,
      monthlyPattern: schedule.monthlyPattern,
      customDates: schedule.customDates,
      excludedDates: schedule.excludedDates,
      endDate: schedule.endDate,
    })

    const futureCandidateDates = candidateDates.filter((date) => date >= now)
    const candidateDays = new Set(futureCandidateDates.map((date) => date.getTime()))
    const scheduleStart = utcDateOnly(new Date(schedule.startDate))
    const scheduleEnd = schedule.endDate ? utcDateOnly(new Date(schedule.endDate)) : null
    const withinSchedule = (date: Date) => date >= scheduleStart && (!scheduleEnd || date <= scheduleEnd)

    // Future visits this edit may change. Skipped and cancelled visits are
    // protected above and never reach here, so a skip stays skipped.
    const futureJobs = await tx.job.findMany({
      where: {
        scheduleId,
        date: { gte: now },
        status: { in: editableStatuses },
        invoiced: false,
        subcontractorPaid: false,
        // Work a vendor has been paid for is a record, like work paid to a
        // cleaner: never removed or rewritten by a schedule edit.
        vendorPaid: false,
        id: { notIn: Array.from(protectedJobIds) },
      },
      select: {
        id: true,
        date: true,
        status: true,
        overrides: true,
        notes: true,
        _count: ONE_OFF_COUNTS,
      },
    })

    // A visit someone changed on its own (moved, a substitute, its own price
    // or time, a note, an add-on or supplies) is kept for as long as the
    // schedule runs, and only the facts nobody changed follow the schedule.
    // These were all deleted and rebuilt from the pattern, which is how a
    // moved clean, a substitute or Hyena's $180 visit vanished on the next
    // save, pause or change going forward (audit CF-03).
    //
    // A visit nobody changed simply follows the pattern: kept and updated on a
    // day the schedule still has, removed on a day it no longer has.
    const removableIds: string[] = []
    const followers = new Map<string, { overrides: string[]; ids: string[] }>()
    for (const job of futureJobs) {
      const keep = hasOneOffChange(job) ? withinSchedule(job.date) : candidateDays.has(job.date.getTime())
      if (!keep) {
        removableIds.push(job.id)
        continue
      }
      // A clean already marked done keeps the facts it was done with.
      if (job.status !== 'SCHEDULED') continue
      const key = overridesKey(job.overrides)
      const group = followers.get(key) ?? { overrides: job.overrides, ids: [] }
      group.ids.push(job.id)
      followers.set(key, group)
    }

    const futureDeleted = removableIds.length > 0
      ? await tx.job.deleteMany({ where: { id: { in: removableIds } } })
      : { count: 0 }
    const deletedCount = futureDeleted.count

    // Past cleans are never touched here, so invoices and cleaner pay for
    // work already done keep the cleaner and rates it was done at.
    let updatedCount = 0
    for (const { overrides, ids } of Array.from(followers.values())) {
      const data = followSchedule(overrides, schedule)
      if (Object.keys(data).length === 0) continue
      const result = await tx.job.updateMany({ where: { id: { in: ids } }, data })
      updatedCount += result.count
    }

    let createdCount = 0
    let skippedCount = 0

    if (futureCandidateDates.length > 0) {
      // Find dates already occupied by this schedule. Different schedules at
      // the same location may legitimately create separate jobs on the same day.
      const existingJobs = await tx.job.findMany({
        where: {
          date: { in: futureCandidateDates },
          scheduleId,
        },
        select: { date: true },
      })
      const existingDates = new Set(existingJobs.map((j) => j.date.getTime()))

      const jobsToCreate = futureCandidateDates
        .filter((date) => {
          if (existingDates.has(date.getTime())) {
            skippedCount++
            return false
          }
          return true
        })
        .map((date) => ({
          locationId: schedule.locationId,
          subcontractorId: schedule.subcontractorId,
          scheduleId,
          date,
          startTime: schedule.timeType === 'SPECIFIC' ? schedule.startTime : null,
          startWindowBegin: schedule.timeType === 'WINDOW' ? schedule.startWindowBegin : null,
          startWindowEnd: schedule.timeType === 'WINDOW' ? schedule.startWindowEnd : null,
          clientRate: schedule.defaultClientRate,
          subcontractorRate: schedule.defaultSubcontractorRate,
        }))

      if (jobsToCreate.length > 0) {
        const result = await tx.job.createMany({ data: jobsToCreate })
        createdCount = result.count
        logger.debug(`[regenerateJobs] Created ${result.count} new jobs for schedule ${scheduleId}`)
      } else {
        logger.debug(`[regenerateJobs] All dates already have jobs for schedule ${scheduleId}`)
      }
    } else {
      logger.debug(`[regenerateJobs] No new jobs to create for schedule ${scheduleId}`)
    }

    // Calculate date range for summary
    const futureDates = candidateDates.filter(d => d >= now).sort((a, b) => a.getTime() - b.getTime())
    const firstJobDate = futureDates.length > 0 ? futureDates[0].toISOString().split('T')[0] : null
    const lastJobDate = futureDates.length > 0 ? futureDates[futureDates.length - 1].toISOString().split('T')[0] : null

    return {
      deletedCount,
      updatedCount,
      createdCount,
      protectedCount,
      skippedCount,
      firstJobDate,
      lastJobDate,
    }
  }, { maxWait: 10000, timeout: 30000 })

  logger.info(`[regenerateJobs] Schedule ${scheduleId} regeneration complete:`, {
    deleted: summary.deletedCount,
    created: summary.createdCount,
    updated: summary.updatedCount,
    protected: summary.protectedCount,
    skipped: summary.skippedCount,
    dateRange: summary.firstJobDate && summary.lastJobDate
      ? `${summary.firstJobDate} → ${summary.lastJobDate}`
      : 'none',
  })

  return summary
}

export type ScheduleChangeDiffKind = 'added' | 'removed' | 'modified' | 'kept'

export interface ScheduleChangeDiffRow {
  iso: string
  kind: ScheduleChangeDiffKind
  cleaner: string | null
  clientRate: number | null
  protectedJob: boolean
  /** Changed on its own (moved, substitute, own price...): kept by the change. */
  oneOff?: boolean
  /** Skipped (cancelled): stays skipped through the change. */
  skipped?: boolean
}

export interface ScheduleChangeDiffResult {
  rows: ScheduleChangeDiffRow[]
  addedCount: number
  removedCount: number
  modifiedCount: number
  keptCount: number
  windowFrom: string
  windowTo: string
}

export interface ScheduleChangeUpdates {
  frequency?: string
  /** Original series anchor, so a diff previews the real dates after a split. */
  cadenceAnchor?: Date | string | null
  daysOfWeek?: string | null
  monthlyPattern?: string | null
  startDate?: Date | string // the change's effectiveFrom (new interval start)
  endDate?: Date | string | null
  defaultClientRate?: number
  defaultSubcontractorRate?: number
  subcontractorId?: string | null
  timeType?: string
  startTime?: string | null
  startWindowBegin?: string | null
  startWindowEnd?: string | null
}

const isoOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/**
 * Per-date diff of a proposed "going forward" schedule change, computed without
 * writing anything. Mirrors how the change actually applies (old pattern stops
 * at the change date, new pattern starts there; past + protected jobs untouched),
 * so the modal preview matches reality. Reuses `calculateScheduleDates`.
 */
export async function diffScheduleChange(
  scheduleId: string,
  updates: ScheduleChangeUpdates,
  windowOpts?: { from?: Date; to?: Date },
): Promise<ScheduleChangeDiffResult> {
  const empty: ScheduleChangeDiffResult = {
    rows: [], addedCount: 0, removedCount: 0, modifiedCount: 0, keptCount: 0, windowFrom: '', windowTo: '',
  }

  const schedule = await prisma.schedule.findUnique({
    where: { id: scheduleId },
    include: { subcontractor: { select: { id: true, name: true } } },
  })
  if (!schedule) return empty

  const today = businessToday()
  const effectiveFrom = updates.startDate ? parseUtcDateOnly(updates.startDate) : today
  const mergedEndDate = updates.endDate !== undefined ? updates.endDate : schedule.endDate

  const windowFrom = windowOpts?.from ? utcDateOnly(windowOpts.from) : startOfUtcMonth(today)
  const farRef = mergedEndDate ? parseUtcDateOnly(mergedEndDate) : effectiveFrom
  const windowTo = windowOpts?.to
    ? utcDateOnly(windowOpts.to)
    : endOfUtcMonth(addUtcMonths(farRef > effectiveFrom ? farRef : effectiveFrom, 2))

  const oldDates = calculateScheduleDates({
    frequency: schedule.frequency,
    cadenceAnchor: schedule.cadenceAnchor ?? null,
    startDate: schedule.startDate,
    endDate: schedule.endDate,
    daysOfWeek: schedule.daysOfWeek,
    monthlyPattern: schedule.monthlyPattern,
    customDates: schedule.customDates,
    excludedDates: schedule.excludedDates,
  }, windowTo).filter((d) => d >= windowFrom && d <= windowTo)

  const newDates = calculateScheduleDates({
    frequency: String(updates.frequency ?? schedule.frequency),
    // The new interval keeps the original series' week parity (the change
    // route copies the anchor), so the preview must count from it too, or an
    // every-two-weeks client previews on the wrong weeks.
    cadenceAnchor: updates.cadenceAnchor ?? schedule.cadenceAnchor ?? schedule.startDate,
    startDate: effectiveFrom,
    endDate: mergedEndDate ?? null,
    daysOfWeek: updates.daysOfWeek !== undefined ? updates.daysOfWeek : schedule.daysOfWeek,
    monthlyPattern: updates.monthlyPattern !== undefined ? updates.monthlyPattern : schedule.monthlyPattern,
    customDates: schedule.customDates,
    excludedDates: schedule.excludedDates,
  }, windowTo).filter((d) => d >= effectiveFrom && d <= windowTo)

  const oldSet = new Set(oldDates.map((d) => d.getTime()))
  const newSet = new Set(newDates.map((d) => d.getTime()))

  // Same-date "modified" detection: did cleaner / rate / time change?
  const cleanerChanged = updates.subcontractorId !== undefined && (updates.subcontractorId ?? null) !== (schedule.subcontractorId ?? null)
  const rateChanged = (updates.defaultClientRate !== undefined && updates.defaultClientRate !== schedule.defaultClientRate)
    || (updates.defaultSubcontractorRate !== undefined && updates.defaultSubcontractorRate !== schedule.defaultSubcontractorRate)
  const timeChanged = (updates.startTime !== undefined && (updates.startTime ?? null) !== (schedule.startTime ?? null))
    || (updates.timeType !== undefined && updates.timeType !== schedule.timeType)
  const attrsChanged = cleanerChanged || rateChanged || timeChanged

  // Protected cleans won't actually change: only a SENT/PAID invoice, a recorded
  // cleaner payment, or a cancellation freezes a clean. A DRAFT invoice does not —
  // a schedule change rebuilds it.
  const protectedJobs = await prisma.job.findMany({
    where: {
      scheduleId,
      date: { gte: windowFrom, lte: windowTo },
      OR: [
        { subcontractorPaid: true },
        { status: 'CANCELLED' },
        { invoiceLineItems: { some: { invoice: { status: { in: ['SENT', 'PAID'] } } } } },
      ],
    },
    select: {
      date: true,
      status: true,
      clientRate: true,
      subcontractor: { select: { name: true } },
      vendor: { select: { name: true } },
    },
  })
  // A protected clean keeps its own facts, so the preview shows those, not the
  // new plan's: a skipped clean is not about to be charged the new price.
  const protectedByMs = new Map(protectedJobs.map((j) => [utcDateOnly(j.date).getTime(), j]))
  const protectedSet = new Set(protectedByMs.keys())

  // Visits changed on their own are kept by the change, with their own facts
  // (audit CF-03), so the preview shows them as kept rather than rebuilt.
  const oneOffJobs = (await prisma.job.findMany({
    where: { scheduleId, date: { gte: windowFrom, lte: windowTo }, status: 'SCHEDULED' },
    select: {
      date: true,
      clientRate: true,
      overrides: true,
      notes: true,
      subcontractor: { select: { name: true } },
      vendor: { select: { name: true } },
      _count: ONE_OFF_COUNTS,
    },
  })).filter(hasOneOffChange)
  const oneOffByMs = new Map(oneOffJobs.map((j) => [utcDateOnly(j.date).getTime(), j]))

  const oldCleaner = schedule.subcontractor?.name ?? null
  const oldClientRate = schedule.defaultClientRate
  let newCleaner = oldCleaner
  if (cleanerChanged) {
    newCleaner = null
    if (updates.subcontractorId) {
      const sub = await prisma.subcontractor.findUnique({ where: { id: updates.subcontractorId }, select: { name: true } })
      newCleaner = sub?.name ?? null
    }
  }
  const newClientRate = updates.defaultClientRate ?? schedule.defaultClientRate

  // Boundary: dates before max(today, effectiveFrom) are unaffected (past, or the
  // old interval still running until the change date).
  const classifyMs = Math.max(effectiveFrom.getTime(), today.getTime())

  const allMs = Array.from(new Set([...oldSet, ...newSet, ...oneOffByMs.keys()])).sort((a, b) => a - b)
  const rows: ScheduleChangeDiffRow[] = []
  for (const ms of allMs) {
    const isProtected = protectedSet.has(ms)
    if (ms < classifyMs) {
      rows.push({ iso: isoOf(ms), kind: 'kept', cleaner: oldCleaner, clientRate: oldClientRate, protectedJob: isProtected })
      continue
    }
    const oneOff = oneOffByMs.get(ms)
    if (oneOff && !isProtected) {
      // Its own facts stay; the ones nobody changed follow the new schedule.
      const ownCleaner = oneOff.overrides.includes('cleaner')
      const ownPrice = oneOff.overrides.includes('clientRate')
      const followsChange = (!ownCleaner && cleanerChanged) || (!ownPrice && rateChanged) || (!oneOff.overrides.includes('time') && timeChanged)
      rows.push({
        iso: isoOf(ms),
        kind: followsChange ? 'modified' : 'kept',
        cleaner: ownCleaner ? (oneOff.vendor?.name ?? oneOff.subcontractor?.name ?? null) : newCleaner,
        clientRate: ownPrice ? oneOff.clientRate : newClientRate,
        protectedJob: false,
        oneOff: true,
      })
      continue
    }
    const inOld = oldSet.has(ms)
    const inNew = newSet.has(ms)
    let kind: ScheduleChangeDiffKind
    let cleaner = newCleaner
    let clientRate: number | null = newClientRate
    if (inOld && inNew) {
      kind = attrsChanged ? 'modified' : 'kept'
    } else if (inOld) {
      kind = 'removed'; cleaner = oldCleaner; clientRate = oldClientRate
    } else {
      kind = 'added'
    }
    // Protected jobs are never removed/modified by regeneration.
    const own = protectedByMs.get(ms)
    if (own) {
      rows.push({
        iso: isoOf(ms),
        kind: 'kept',
        cleaner: own.vendor?.name ?? own.subcontractor?.name ?? null,
        clientRate: own.clientRate,
        protectedJob: true,
        ...(own.status === 'CANCELLED' ? { skipped: true } : {}),
      })
      continue
    }
    rows.push({ iso: isoOf(ms), kind, cleaner, clientRate, protectedJob: isProtected })
  }

  return {
    rows,
    addedCount: rows.filter((r) => r.kind === 'added').length,
    removedCount: rows.filter((r) => r.kind === 'removed').length,
    modifiedCount: rows.filter((r) => r.kind === 'modified').length,
    keptCount: rows.filter((r) => r.kind === 'kept').length,
    windowFrom: isoOf(windowFrom.getTime()),
    windowTo: isoOf(windowTo.getTime()),
  }
}
