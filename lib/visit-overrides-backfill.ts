import type { PrismaClient } from '@prisma/client'
import { businessToday } from './business-time'
import { calculateScheduleDates, parseUtcDateOnly, utcDateOnly } from './schedule-dates'
import {
  VISIT_OVERRIDES,
  scheduleTime,
  type ScheduleDefaults,
  type VisitFacts,
  type VisitOverride,
} from './visit-overrides'

/**
 * Give visits changed before `Job.overrides` existed the record new edits get.
 *
 * Until now every schedule edit rebuilt the future from the pattern, so a
 * future visit that differs from its schedule today was usually changed on
 * its own since the last edit: a substitute, its own time or price. Those
 * differences are its one-off changes. Recording them means the next schedule
 * edit keeps them, as it will for every edit from now on (audit CF-03).
 *
 * A visit OFF the pattern is only treated as moved when its schedule shows a
 * move near it: moving a visit adds its original day to the schedule's
 * excluded days. Older versions of the app also built stray visits off the
 * pattern (Design Studio VOID had a Wednesday next to most of its Thursdays),
 * and marking those as moved would keep them forever. They are reported as
 * strays instead, for the cleanup list, and the next schedule rebuild
 * removes them.
 *
 * Only future, scheduled visits on active schedules: the past is never
 * rebuilt, and skips are already kept.
 */

const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.005
const WEEK_MS = 7 * 86400000

/** Days a move took a visit away from: the schedule's excluded days. */
export function excludedDays(excludedDates: string | null): number[] {
  if (!excludedDates) return []
  try {
    return (JSON.parse(excludedDates) as string[]).map(day => parseUtcDateOnly(day).getTime())
  } catch {
    return []
  }
}

export function inferOverrides(
  visit: VisitFacts,
  schedule: ScheduleDefaults,
  patternDays: ReadonlySet<number>,
  movedFromDays: readonly number[] = [],
): { overrides: VisitOverride[]; stray: boolean } {
  const found = new Set<VisitOverride>()
  const day = utcDateOnly(visit.date).getTime()
  let stray = false
  if (!patternDays.has(day)) {
    if (movedFromDays.some(from => Math.abs(from - day) <= WEEK_MS)) found.add('date')
    else stray = true
  }
  const time = scheduleTime(schedule)
  if (
    (visit.startTime ?? null) !== (time.startTime ?? null) ||
    (visit.startWindowBegin ?? null) !== (time.startWindowBegin ?? null) ||
    (visit.startWindowEnd ?? null) !== (time.startWindowEnd ?? null)
  ) {
    found.add('time')
  }
  if (visit.vendorId !== null || visit.subcontractorId !== schedule.subcontractorId) found.add('cleaner')
  if (!sameMoney(visit.clientRate, schedule.defaultClientRate)) found.add('clientRate')
  if (!sameMoney(visit.subcontractorRate, schedule.defaultSubcontractorRate)) found.add('cleanerRate')
  // A stray is not a one-off: recording its differences would keep it.
  if (stray) return { overrides: [], stray }
  return { overrides: VISIT_OVERRIDES.filter(field => found.has(field)), stray }
}

export interface OverrideBackfillRow {
  jobId: string
  client: string
  place: string
  date: string
  overrides: VisitOverride[]
}

export interface StrayVisitRow {
  jobId: string
  client: string
  place: string
  date: string
  status: string
}

/**
 * Visits on days their schedule never produces and no move explains. Past and
 * future, any status but cancelled: a stray marked completed is billed and
 * paid like real work.
 */
export async function findStrayVisits(db: PrismaClient, { since }: { since: Date }): Promise<StrayVisitRow[]> {
  const schedules = await db.schedule.findMany({
    include: {
      location: { select: { name: true, client: { select: { name: true } } } },
      jobs: { where: { date: { gte: since }, status: { not: 'CANCELLED' } }, orderBy: { date: 'asc' } },
    },
  })
  const rows: StrayVisitRow[] = []
  for (const schedule of schedules) {
    if (schedule.jobs.length === 0) continue
    const lastVisit = schedule.jobs[schedule.jobs.length - 1].date
    const patternDays = new Set(
      calculateScheduleDates({
        frequency: schedule.frequency,
        cadenceAnchor: schedule.cadenceAnchor ?? null,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        daysOfWeek: schedule.daysOfWeek,
        monthlyPattern: schedule.monthlyPattern,
        customDates: schedule.customDates,
        excludedDates: schedule.excludedDates,
      }, lastVisit).map(day => day.getTime()),
    )
    const movedFrom = excludedDays(schedule.excludedDates)
    for (const visit of schedule.jobs) {
      const day = utcDateOnly(visit.date).getTime()
      if (patternDays.has(day) || visit.overrides.includes('date')) continue
      if (movedFrom.some(from => Math.abs(from - day) <= WEEK_MS)) continue
      rows.push({
        jobId: visit.id,
        client: schedule.location.client.name,
        place: schedule.location.name,
        date: visit.date.toISOString().slice(0, 10),
        status: visit.status,
      })
    }
  }
  return rows
}

export async function backfillVisitOverrides(
  db: PrismaClient,
  { apply, today = businessToday() }: { apply: boolean; today?: Date },
): Promise<{ rows: OverrideBackfillRow[]; strays: number }> {
  const schedules = await db.schedule.findMany({
    where: { isActive: true },
    include: {
      location: { select: { name: true, client: { select: { name: true } } } },
      jobs: {
        where: { date: { gte: today }, status: 'SCHEDULED', overrides: { isEmpty: true } },
        orderBy: { date: 'asc' },
      },
    },
  })

  const rows: OverrideBackfillRow[] = []
  let strays = 0
  for (const schedule of schedules) {
    if (schedule.jobs.length === 0) continue
    const lastVisit = schedule.jobs[schedule.jobs.length - 1].date
    const patternDays = new Set(
      calculateScheduleDates({
        frequency: schedule.frequency,
        cadenceAnchor: schedule.cadenceAnchor ?? null,
        startDate: schedule.startDate,
        endDate: schedule.endDate,
        daysOfWeek: schedule.daysOfWeek,
        monthlyPattern: schedule.monthlyPattern,
        customDates: schedule.customDates,
        excludedDates: schedule.excludedDates,
      }, lastVisit).map(day => day.getTime()),
    )
    const movedFrom = excludedDays(schedule.excludedDates)
    for (const visit of schedule.jobs) {
      const { overrides, stray } = inferOverrides(visit, schedule, patternDays, movedFrom)
      if (stray) strays++
      if (overrides.length === 0) continue
      rows.push({
        jobId: visit.id,
        client: schedule.location.client.name,
        place: schedule.location.name,
        date: visit.date.toISOString().slice(0, 10),
        overrides,
      })
    }
  }

  if (apply) {
    for (const row of rows) {
      await db.job.update({ where: { id: row.jobId }, data: { overrides: row.overrides } })
    }
  }
  return { rows, strays }
}
