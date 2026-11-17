/**
 * Pauses, breaks, stopping and restarting (Josh's checklist, section 4).
 *
 * One model for all of them. A pause ends the schedule interval the day before
 * it starts and records the pause on that interval:
 *
 *   BREAK        dates set. A copy of the interval restarts the day after the
 *                break, on the same weeks (the cadence anchor is kept). A
 *                flat-rate client is billed as chosen for the break: no
 *                credit unless one is picked.
 *   PAUSE        open-ended. Nothing is scheduled, billed or paid after it
 *                starts, until a restart date is set (restartPause). The gap
 *                stays a pause once restarted, so it is never billed.
 *   CLIENT_STOP  a PAUSE made by stopping the client. Restarting the client
 *                restarts exactly these, from the restart date.
 *
 * What is kept:
 *   - visits before the pause are never touched;
 *   - skips and one-off changes after a break move to the restarted interval
 *     (lib/carry-visits.ts);
 *   - visits inside the pause that had a one-off change are written down on
 *     the interval (pauseRemovedVisits), so a restart or an undo puts them back;
 *   - skips are cancelled visits, which a rebuild never removes, so they stay.
 *
 * Undo (undoPause) puts the interval back as it was: its end date, the visits
 * the restart had, the changed visits inside the pause, and no pause, so it
 * can be paused again.
 *
 * Dates are "yyyy-MM-dd" in Los Angeles; "today" is businessTodayKey().
 */
import { Prisma } from '@prisma/client'
import { prisma } from './db'
import { businessTodayKey } from './business-time'
import { parseDateOnlyForStorage } from './date-only'
import { carryVisitsForward } from './carry-visits'
import { regenerateJobsForSchedule } from './regenerate-schedule-jobs'
import { hasOneOffChange, ONE_OFF_COUNTS } from './visit-overrides'
import { hasFinalInvoice } from './invoice-status'

export type PauseKind = 'BREAK' | 'PAUSE' | 'CLIENT_STOP'
/** What a flat-rate client is credited for a pause. */
export type ClientCredit = 'none' | 'share' | 'custom'
/** How a flat-paid cleaner's month changes: the same way as the client's, or by a set amount. */
export type CleanerReduction = 'same' | 'custom'

export class PauseError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message)
    this.name = 'PauseError'
  }
}

/** The kind of a pause. Older pauses stored none: with an end they are breaks, without one pauses. */
export function pauseKindOf(s: { pauseKind?: string | null; pauseFrom: Date | null; pauseTo: Date | null }): PauseKind | null {
  if (!s.pauseFrom) return null
  if (s.pauseKind === 'BREAK' || s.pauseKind === 'PAUSE' || s.pauseKind === 'CLIENT_STOP') return s.pauseKind
  return s.pauseTo ? 'BREAK' : 'PAUSE'
}

/** Open-ended kinds: nothing is billed or paid inside them, before or after a restart. */
export const isStopKind = (kind: PauseKind | null) => kind === 'PAUSE' || kind === 'CLIENT_STOP'

/**
 * The credit a pause gets when none is chosen: none for a break (Josh: nothing
 * is credited unless you choose it), the share after it starts for an
 * open-ended pause (nothing is billed after the start date).
 */
export const defaultCredit = (kind: PauseKind): ClientCredit => (kind === 'BREAK' ? 'none' : 'share')

const DAY = 86_400_000
const store = (key: string) => parseDateOnlyForStorage(key)!
const keyOf = (date: Date) => date.toISOString().slice(0, 10)
const shiftKey = (key: string, days: number) => keyOf(new Date(store(key).getTime() + days * DAY))
const storedKey = (date: Date | null | undefined) => (date ? keyOf(parseDateOnlyForStorage(date)!) : null)

/** The stored billing fields for a credit choice. A per-clean client has no visits to bill, so nothing to credit. */
export function billingFields(
  clientPayType: string | null,
  credit: ClientCredit,
  creditAmount: number | null | undefined,
): { pauseBilling: string; pauseCreditMode: string | null; pauseCreditAmount: number | null } {
  if (clientPayType !== 'FLAT_RATE') return { pauseBilling: 'REDUCE', pauseCreditMode: null, pauseCreditAmount: null }
  if (credit === 'none') return { pauseBilling: 'FULL', pauseCreditMode: null, pauseCreditAmount: null }
  if (credit === 'custom') return { pauseBilling: 'REDUCE', pauseCreditMode: 'CUSTOM', pauseCreditAmount: creditAmount ?? 0 }
  return { pauseBilling: 'REDUCE', pauseCreditMode: 'VISITS', pauseCreditAmount: null }
}

// ── Visits inside a pause that had one-off changes ──────────────────────────

interface KeptAddOn {
  description: string
  clientRate: number
  subcontractorRate: number
  frequency: string | null
  vendorId: string | null
  subcontractorId: string | null
  dayOfWeek: number | null
}
export interface KeptVisit {
  date: string
  status: string
  startTime: string | null
  startWindowBegin: string | null
  startWindowEnd: string | null
  clientRate: number
  subcontractorRate: number
  subcontractorId: string | null
  vendorId: string | null
  cancellationFee: number | null
  notes: string | null
  isTrial: boolean
  trialNotes: string | null
  overrides: string[]
  addOns: KeptAddOn[]
}

const asKept = (value: Prisma.JsonValue | null | undefined): KeptVisit[] =>
  Array.isArray(value) ? (value as unknown as KeptVisit[]) : []

/**
 * The visits from `fromKey` (to `toKey`, if given) that a rebuild would remove
 * and that someone had changed: not yet invoiced or paid, not skipped (skips
 * are never removed), with a one-off change.
 */
async function changedVisitsToKeep(
  tx: Prisma.TransactionClient,
  scheduleId: string,
  fromKey: string,
  toKey: string | null,
): Promise<KeptVisit[]> {
  const visits = await tx.job.findMany({
    where: {
      scheduleId,
      date: { gte: store(fromKey), ...(toKey ? { lte: store(toKey) } : {}) },
      status: 'SCHEDULED',
      subcontractorPaid: false,
      vendorPaid: false,
    },
    include: {
      addOnServices: true,
      invoiceLineItems: { select: { invoice: { select: { status: true } } } },
      _count: ONE_OFF_COUNTS,
    },
    orderBy: { date: 'asc' },
  })
  return visits
    .filter(v => !hasFinalInvoice(v.invoiceLineItems) && hasOneOffChange(v))
    .map(v => ({
      date: keyOf(v.date),
      status: v.status,
      startTime: v.startTime,
      startWindowBegin: v.startWindowBegin,
      startWindowEnd: v.startWindowEnd,
      clientRate: v.clientRate,
      subcontractorRate: v.subcontractorRate,
      subcontractorId: v.subcontractorId,
      vendorId: v.vendorId,
      cancellationFee: v.cancellationFee,
      notes: v.notes,
      isTrial: v.isTrial,
      trialNotes: v.trialNotes,
      overrides: v.overrides,
      addOns: v.addOnServices.map(a => ({
        description: a.description,
        clientRate: a.clientRate,
        subcontractorRate: a.subcontractorRate,
        frequency: a.frequency,
        vendorId: a.vendorId,
        subcontractorId: a.subcontractorId,
        dayOfWeek: a.dayOfWeek,
      })),
    }))
}

/**
 * Put kept visits back on an interval. A plain visit already there that day
 * gives way; a visit with its own changes, or one on an invoice or paid, stays
 * and the kept one is dropped. Returns how many were put back.
 */
async function putBackVisits(
  tx: Prisma.TransactionClient,
  scheduleId: string,
  locationId: string,
  visits: readonly KeptVisit[],
): Promise<number> {
  let restored = 0
  for (const v of visits) {
    const date = store(v.date)
    const there = await tx.job.findUnique({
      where: { unique_schedule_date: { scheduleId, date } },
      include: { invoiceLineItems: { select: { invoice: { select: { status: true } } } }, _count: ONE_OFF_COUNTS },
    })
    if (there) {
      const plain = there.status === 'SCHEDULED' && !there.invoiced && !there.subcontractorPaid && !there.vendorPaid
        && !hasFinalInvoice(there.invoiceLineItems) && !hasOneOffChange(there)
      if (!plain) continue
      await tx.job.delete({ where: { id: there.id } })
    }
    await tx.job.create({
      data: {
        scheduleId,
        locationId,
        date,
        status: v.status,
        startTime: v.startTime,
        startWindowBegin: v.startWindowBegin,
        startWindowEnd: v.startWindowEnd,
        clientRate: v.clientRate,
        subcontractorRate: v.subcontractorRate,
        subcontractorId: v.subcontractorId,
        vendorId: v.vendorId,
        cancellationFee: v.cancellationFee,
        notes: v.notes,
        isTrial: v.isTrial,
        trialNotes: v.trialNotes,
        overrides: v.overrides,
        addOnServices: { create: v.addOns.map(a => ({ ...a, isRecurring: false })) },
      },
    })
    restored++
  }
  return restored
}

// ── The interval a restart creates ──────────────────────────────────────────

type ScheduleRow = NonNullable<Awaited<ReturnType<typeof loadSchedule>>>

function loadSchedule(id: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  return db.schedule.findUnique({
    where: { id },
    include: {
      location: { select: { id: true, clientId: true } },
      recurringAddOnServices: { where: { isRecurring: true } },
    },
  })
}

/** A copy of the interval from `startKey`, on the same weeks and terms, with its recurring add-ons. */
async function createRestart(
  tx: Prisma.TransactionClient,
  schedule: ScheduleRow,
  startKey: string,
  endDate: Date | null,
  carryAddOns: boolean,
) {
  const restart = await tx.schedule.create({
    data: {
      locationId: schedule.locationId,
      frequency: schedule.frequency,
      daysOfWeek: schedule.daysOfWeek,
      monthlyPattern: schedule.monthlyPattern,
      customDates: schedule.customDates,
      startDate: store(startKey),
      // Week parity counts from the original series, or an every-two-weeks
      // client comes back on the wrong weeks.
      cadenceAnchor: schedule.cadenceAnchor ?? schedule.startDate,
      endDate,
      defaultClientRate: schedule.defaultClientRate,
      defaultSubcontractorRate: schedule.defaultSubcontractorRate,
      clientPayType: schedule.clientPayType,
      subcontractorPayType: schedule.subcontractorPayType,
      subcontractorId: schedule.subcontractorId,
      paymentCadenceOverride: schedule.paymentCadenceOverride,
      cleanerInvoiceUnit: schedule.cleanerInvoiceUnit,
      timeType: schedule.timeType,
      startTime: schedule.startTime,
      startWindowBegin: schedule.startWindowBegin,
      startWindowEnd: schedule.startWindowEnd,
      isActive: true,
      excludedDates: schedule.excludedDates,
    },
  })
  if (carryAddOns && schedule.recurringAddOnServices.length > 0) {
    await tx.addOnService.createMany({
      data: schedule.recurringAddOnServices.map(a => ({
        scheduleId: restart.id,
        description: a.description,
        clientRate: a.clientRate,
        subcontractorRate: a.subcontractorRate,
        frequency: a.frequency,
        isRecurring: true,
        // Who does the add-on goes with it (a vendor's window cleaning stays the vendor's).
        vendorId: a.vendorId,
        subcontractorId: a.subcontractorId,
        dayOfWeek: a.dayOfWeek,
      })),
    })
  }
  // Skips and one-off changes from the restart on carry over to it.
  await carryVisitsForward(tx, schedule.id, restart.id, store(startKey))
  return restart
}

const TX = { maxWait: 10000, timeout: 30000 }

// ── Pause ───────────────────────────────────────────────────────────────────

export interface PauseRequest {
  /** First day of the pause. */
  from: string
  /** Last day of a break; null for an open-ended pause. */
  to: string | null
  kind?: PauseKind
  name?: string | null
  credit?: ClientCredit
  creditAmount?: number | null
  cleaner?: CleanerReduction
  cleanerAmount?: number | null
  carryAddOns?: boolean
  /** Los Angeles today; for tests. */
  today?: string
}

export interface PauseResult {
  pausedScheduleId: string
  resumeScheduleId: string | null
  kind: PauseKind
}

export async function pauseSchedule(scheduleId: string, req: PauseRequest): Promise<PauseResult> {
  const today = req.today ?? businessTodayKey()
  const kind: PauseKind = req.kind ?? (req.to ? 'BREAK' : 'PAUSE')
  const credit = req.credit ?? defaultCredit(kind)
  const cleaner = req.cleaner ?? 'same'

  const schedule = await loadSchedule(scheduleId)
  if (!schedule) throw new PauseError('Schedule not found', 404)
  if (schedule.pauseFrom) {
    throw new PauseError('This service is already paused. Undo that pause, or set its restart, first.', 409)
  }
  if (kind === 'BREAK' && !req.to) throw new PauseError('A break needs a last day.')
  if (kind !== 'BREAK' && req.to) throw new PauseError('An open-ended pause has no last day. Set the restart later.')
  if (req.from < today) throw new PauseError("The pause can't start before today.")
  const startKey = storedKey(schedule.startDate)!
  if (req.from < startKey) throw new PauseError("The pause can't start before the service does.")
  const endKey = storedKey(schedule.endDate)
  if (endKey && req.from > endKey) throw new PauseError("The pause can't start after the service ends.")
  if (req.to && req.to < req.from) throw new PauseError("The break can't end before it starts.")
  if (credit === 'custom' && !(req.creditAmount && req.creditAmount > 0)) {
    throw new PauseError('Enter a credit amount greater than zero.')
  }
  if (cleaner === 'custom' && (req.cleanerAmount == null || req.cleanerAmount < 0)) {
    throw new PauseError("Enter the amount to take off the cleaner's month (0 or more).")
  }

  const dayBefore = shiftKey(req.from, -1)
  // Never extend a service that already ends before the pause.
  const newEnd = endKey && endKey < dayBefore ? endKey : dayBefore
  const restartKey = req.to ? shiftKey(req.to, 1) : null
  const restartsAfterEnd = restartKey && endKey && restartKey > endKey

  let resumeScheduleId: string | null = null
  await prisma.$transaction(async (tx) => {
    // Changed visits inside the pause are written down before the rebuild removes them.
    const kept = await changedVisitsToKeep(tx, schedule.id, req.from, req.to)
    if (restartKey && !restartsAfterEnd) {
      const restart = await createRestart(tx, schedule, restartKey, schedule.endDate, req.carryAddOns ?? true)
      resumeScheduleId = restart.id
    }
    await tx.schedule.update({
      where: { id: schedule.id },
      data: {
        endDate: store(newEnd),
        endBeforePause: schedule.endDate,
        pauseFrom: store(req.from),
        pauseTo: req.to ? store(req.to) : null,
        pauseKind: kind,
        pauseName: req.name?.trim() || null,
        ...billingFields(schedule.clientPayType, credit, req.creditAmount),
        pauseCleanerMode: schedule.subcontractorPayType === 'FLAT_RATE' ? cleaner.toUpperCase() : null,
        pauseCleanerAmount: schedule.subcontractorPayType === 'FLAT_RATE' && cleaner === 'custom' ? req.cleanerAmount ?? 0 : null,
        pauseResumeId: resumeScheduleId,
        pauseRemovedVisits: kept.length > 0 ? (kept as unknown as Prisma.InputJsonValue) : undefined,
      },
    })
  }, TX)

  await regenerateJobsForSchedule(schedule.id, { rebuildDraftInvoicedJobs: true })
  if (resumeScheduleId) await regenerateJobsForSchedule(resumeScheduleId, { rebuildDraftInvoicedJobs: true })
  return { pausedScheduleId: schedule.id, resumeScheduleId, kind }
}

// ── Restart an open-ended pause ─────────────────────────────────────────────

export async function restartPause(
  scheduleId: string,
  restartKey: string,
  opts: { today?: string } = {},
): Promise<{ resumeScheduleId: string }> {
  const today = opts.today ?? businessTodayKey()
  const schedule = await loadSchedule(scheduleId)
  if (!schedule) throw new PauseError('Schedule not found', 404)
  const kind = pauseKindOf(schedule)
  if (!isStopKind(kind)) throw new PauseError("This service isn't on an open-ended pause.", 409)
  if (schedule.pauseTo) throw new PauseError(`A restart is already set for ${shiftKey(storedKey(schedule.pauseTo)!, 1)}.`, 409)
  const fromKey = storedKey(schedule.pauseFrom)!
  if (restartKey < today) throw new PauseError("The restart can't be before today.")
  if (restartKey <= fromKey) throw new PauseError('The restart has to be after the pause starts. To cancel the pause, use Undo.')
  const originalEnd = storedKey(schedule.endBeforePause)
  if (originalEnd && restartKey > originalEnd) {
    throw new PauseError(`The service was set to end on ${originalEnd}, before this restart.`)
  }

  let resumeScheduleId = ''
  await prisma.$transaction(async (tx) => {
    const restart = await createRestart(tx, schedule, restartKey, schedule.endBeforePause, true)
    resumeScheduleId = restart.id
    // Changed visits from the restart on come back on the restarted interval;
    // the ones inside the pause stay written down, for an undo.
    const kept = asKept(schedule.pauseRemovedVisits)
    await putBackVisits(tx, restart.id, schedule.locationId, kept.filter(v => v.date >= restartKey))
    const stillKept = kept.filter(v => v.date < restartKey)
    await tx.schedule.update({
      where: { id: schedule.id },
      data: {
        pauseTo: store(shiftKey(restartKey, -1)),
        pauseResumeId: restart.id,
        pauseRemovedVisits: stillKept.length > 0 ? (stillKept as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      },
    })
  }, TX)

  await regenerateJobsForSchedule(resumeScheduleId, { rebuildDraftInvoicedJobs: true })
  return { resumeScheduleId }
}

// ── Undo ────────────────────────────────────────────────────────────────────

/** The interval a break restarted as. Older pauses did not record it: found by place, day and pattern. */
async function restartOf(schedule: ScheduleRow) {
  if (schedule.pauseResumeId) return loadSchedule(schedule.pauseResumeId)
  if (!schedule.pauseTo) return null
  const day = store(shiftKey(storedKey(schedule.pauseTo)!, 1))
  const found = await prisma.schedule.findFirst({
    where: { locationId: schedule.locationId, startDate: day, frequency: schedule.frequency, id: { not: schedule.id } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  })
  return found ? loadSchedule(found.id) : null
}

export async function undoPause(scheduleId: string): Promise<{ restoredVisits: number; movedBack: number }> {
  const schedule = await loadSchedule(scheduleId)
  if (!schedule) throw new PauseError('Schedule not found', 404)
  if (!schedule.pauseFrom) throw new PauseError("This service isn't paused.", 409)
  const restart = await restartOf(schedule)

  if (restart) {
    if (restart.pauseFrom) {
      throw new PauseError('The service was paused again after this break. Undo the later pause first.', 409)
    }
    // Work on the restarted interval that is invoiced or paid ties records to
    // it, so it can't be folded back.
    const [locked, paidCoverage, invoiceCoverage] = await Promise.all([
      prisma.job.count({
        where: {
          scheduleId: restart.id,
          OR: [
            { subcontractorPaid: true },
            { vendorPaid: true },
            { invoiceLineItems: { some: { invoice: { status: { notIn: ['DRAFT', 'VOID'] } } } } },
          ],
        },
      }),
      prisma.subcontractorPaymentCoverage.count({ where: { scheduleId: restart.id } }),
      prisma.invoiceCoverage.count({ where: { scheduleId: restart.id } }),
    ])
    if (locked + paidCoverage + invoiceCoverage > 0) {
      throw new PauseError(
        "This break can't be undone: visits after it are already on a sent invoice or paid. Change the restart instead.",
        409,
      )
    }
  }

  let restoredVisits = 0
  let movedBack = 0
  await prisma.$transaction(async (tx) => {
    if (restart) {
      // The restarted interval's visits go back, with their skips and changes.
      const visits = await tx.job.findMany({ where: { scheduleId: restart.id }, select: { id: true, date: true } })
      const taken = new Set((await tx.job.findMany({
        where: { scheduleId: schedule.id, date: { in: visits.map(v => v.date) } },
        select: { date: true },
      })).map(v => v.date.getTime()))
      const back = visits.filter(v => !taken.has(v.date.getTime())).map(v => v.id)
      if (back.length > 0) await tx.job.updateMany({ where: { id: { in: back } }, data: { scheduleId: schedule.id } })
      movedBack = back.length
      await tx.schedule.delete({ where: { id: restart.id } })
    }
    await tx.schedule.update({
      where: { id: schedule.id },
      data: {
        // Older pauses (no kind stored) did not record the end they replaced:
        // their restart carried it.
        endDate: schedule.pauseKind ? schedule.endBeforePause : restart?.endDate ?? null,
        endBeforePause: null,
        pauseFrom: null,
        pauseTo: null,
        pauseKind: null,
        pauseName: null,
        pauseBilling: null,
        pauseCreditMode: null,
        pauseCreditAmount: null,
        pauseCleanerMode: null,
        pauseCleanerAmount: null,
        pauseResumeId: null,
        pauseRemovedVisits: Prisma.DbNull,
      },
    })
    restoredVisits = await putBackVisits(tx, schedule.id, schedule.locationId, asKept(schedule.pauseRemovedVisits))
  }, TX)

  await regenerateJobsForSchedule(schedule.id, { rebuildDraftInvoicedJobs: true })
  return { restoredVisits, movedBack }
}

// ── Stopping and restarting a client ────────────────────────────────────────

/**
 * Stop a client from `fromKey`: every service still running then gets an
 * open-ended pause (CLIENT_STOP), so its visits from that day go and nothing
 * before it changes. One-off visits from that day that are not invoiced or
 * paid are removed too. The client is marked inactive once the stop has
 * begun: today for a stop from today, otherwise by the nightly job on the
 * stop day (deactivateStartedStops). Until then they are still a client with
 * cleans to do, on every screen (Nov 17 test round: a stop from Dec 14 took
 * the client off the Dashboard for November straight away).
 */
export async function stopClient(
  clientId: string,
  opts: { from?: string; today?: string } = {},
): Promise<{ paused: number; oneOffsRemoved: number }> {
  const today = opts.today ?? businessTodayKey()
  const from = opts.from ?? today
  if (from < today) throw new PauseError("The stop can't be before today.")
  const schedules = await prisma.schedule.findMany({
    where: { location: { clientId }, isActive: true, pauseFrom: null },
    select: { id: true, startDate: true, endDate: true },
  })
  let paused = 0
  for (const s of schedules) {
    const endKey = storedKey(s.endDate)
    if (endKey && endKey < from) continue
    const startKey = storedKey(s.startDate)!
    await pauseSchedule(s.id, { from: startKey > from ? startKey : from, to: null, kind: 'CLIENT_STOP', today })
    paused++
  }

  const oneOffs = await prisma.job.findMany({
    where: {
      location: { clientId },
      scheduleId: null,
      date: { gte: store(from) },
      status: { in: ['SCHEDULED', 'CANCELLED'] },
      invoiced: false,
      subcontractorPaid: false,
      vendorPaid: false,
    },
    select: { id: true },
  })
  if (oneOffs.length > 0) await prisma.job.deleteMany({ where: { id: { in: oneOffs.map(j => j.id) } } })
  if (from <= today) await prisma.client.update({ where: { id: clientId }, data: { isActive: false } })
  return { paused, oneOffsRemoved: oneOffs.length }
}

/** True when the client has a stop set that has not been restarted (begun or not). */
export async function hasClientStop(clientId: string): Promise<boolean> {
  const n = await prisma.schedule.count({
    where: { location: { clientId }, pauseKind: 'CLIENT_STOP', pauseTo: null, pauseFrom: { not: null } },
  })
  return n > 0
}

/**
 * The nightly half of stopClient: clients whose stop day has come are marked
 * inactive. Run after the night's visits are marked done, so the last cleans
 * before the stop are counted first.
 */
export async function deactivateStartedStops(todayKey: string = businessTodayKey()): Promise<number> {
  const res = await prisma.client.updateMany({
    where: {
      isActive: true,
      locations: { some: { schedules: { some: { pauseKind: 'CLIENT_STOP', pauseTo: null, pauseFrom: { lte: store(todayKey) } } } } },
    },
    data: { isActive: false },
  })
  return res.count
}

/**
 * Restart a stopped client from `restartKey`: the services the stop paused
 * come back from that day only, with their skips. A service whose pause
 * starts on or after the restart simply has its pause undone.
 *
 * A client stopped before this existed has no CLIENT_STOP pauses: its
 * services were switched off and their future visits cancelled. Those
 * services (the ones not already ended by the restart) are first turned into
 * open-ended pauses from today, with the cancelled visits from the stop
 * cleared, and restarted the same way.
 */
export async function restartClient(
  clientId: string,
  restartKey: string,
  opts: { today?: string } = {},
): Promise<{ restarted: number }> {
  const today = opts.today ?? businessTodayKey()
  if (restartKey < today) throw new PauseError("The restart can't be before today.")

  let stopped = await prisma.schedule.findMany({
    where: { location: { clientId }, pauseKind: 'CLIENT_STOP', pauseTo: null, pauseFrom: { not: null } },
    select: { id: true, pauseFrom: true },
  })
  if (stopped.length === 0) stopped = await convertOldStop(clientId, restartKey, today)

  await prisma.client.update({ where: { id: clientId }, data: { isActive: true } })
  for (const s of stopped) {
    if (restartKey <= storedKey(s.pauseFrom)!) await undoPause(s.id)
    else await restartPause(s.id, restartKey, { today })
  }
  return { restarted: stopped.length }
}

/** See restartClient: a client stopped the old way, as CLIENT_STOP pauses from today. */
async function convertOldStop(clientId: string, restartKey: string, today: string) {
  const old = await prisma.schedule.findMany({
    where: { location: { clientId }, isActive: false, pauseFrom: null },
    select: { id: true, startDate: true, endDate: true, clientPayType: true },
  })
  const out: { id: string; pauseFrom: Date }[] = []
  for (const s of old) {
    const endKey = storedKey(s.endDate)
    if (endKey && endKey < restartKey) continue
    const startKey = storedKey(s.startDate)!
    const from = startKey > today ? startKey : today
    await prisma.$transaction(async (tx) => {
      // The old stop cancelled every future visit. Those go; a cancellation
      // with a fee or a change of its own is a real one and stays.
      const cancelled = await tx.job.findMany({
        where: { scheduleId: s.id, date: { gte: store(today) }, status: { in: ['CANCELLED', 'SCHEDULED'] }, invoiced: false, subcontractorPaid: false, vendorPaid: false, cancellationFee: null },
        select: { id: true, overrides: true, notes: true, _count: ONE_OFF_COUNTS },
      })
      const ids = cancelled.filter(v => !hasOneOffChange(v)).map(v => v.id)
      if (ids.length > 0) await tx.job.deleteMany({ where: { id: { in: ids } } })
      await tx.schedule.update({
        where: { id: s.id },
        data: {
          isActive: true,
          endDate: store(shiftKey(from, -1)),
          endBeforePause: s.endDate,
          pauseFrom: store(from),
          pauseTo: null,
          pauseKind: 'CLIENT_STOP',
          ...billingFields(s.clientPayType, defaultCredit('CLIENT_STOP'), null),
        },
      })
    }, TX)
    out.push({ id: s.id, pauseFrom: store(from) })
  }
  return out
}
