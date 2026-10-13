import type { PrismaClient } from '@prisma/client'
import { businessToday } from './business-time'
import { calculateScheduleDates, utcDateOnly } from './schedule-dates'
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
 * Until now every schedule edit rebuilt the future from the pattern, so any
 * future visit that differs from its schedule today was changed on its own
 * since the last edit: moved off the pattern, a substitute, its own time or
 * price. Those differences are exactly its one-off changes. Recording them
 * means the next schedule edit keeps them, as it will for every edit from now
 * on (audit CF-03).
 *
 * Only future, scheduled visits on active schedules: the past is never
 * rebuilt, and skips are already kept.
 */

const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.005

export function inferOverrides(
  visit: VisitFacts,
  schedule: ScheduleDefaults,
  patternDays: ReadonlySet<number>,
): VisitOverride[] {
  const found = new Set<VisitOverride>()
  if (!patternDays.has(utcDateOnly(visit.date).getTime())) found.add('date')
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
  return VISIT_OVERRIDES.filter(field => found.has(field))
}

export interface OverrideBackfillRow {
  jobId: string
  client: string
  place: string
  date: string
  overrides: VisitOverride[]
}

export async function backfillVisitOverrides(
  db: PrismaClient,
  { apply, today = businessToday() }: { apply: boolean; today?: Date },
): Promise<OverrideBackfillRow[]> {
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
    for (const visit of schedule.jobs) {
      const overrides = inferOverrides(visit, schedule, patternDays)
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
  return rows
}
