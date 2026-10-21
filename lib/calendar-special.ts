/**
 * What the calendar's "Special cleans" rail lists.
 *
 * The rail is titled "First cleans, trials and one-offs flagged ahead", but it
 * listed one-offs only, so a trial on a schedule (The Beehive) never appeared.
 * The ★ on a card stays on one-offs only (the design's rule); the rail lists
 * all three, and never a skipped visit.
 *
 * Pure: no React, no Prisma.
 */
import { isSameDay } from 'date-fns'

export interface RailJob {
  date: Date | string
  status: string
  isTrial?: boolean | null
  scheduleId: string | null
  schedule?: { startDate: Date | string; cadenceAnchor?: Date | string | null } | null
}

/** A one-off clean: no recurring schedule. These carry the ★. */
export function isOneOffClean(job: Pick<RailJob, 'scheduleId'>): boolean {
  return !job.scheduleId
}

/**
 * A schedule's very first clean. Not the first clean of a later plan in the
 * same series: a change going forward or a restart after a pause keeps the
 * series' original anchor, so an anchor before the plan's start means the
 * client was already being cleaned.
 */
export function isFirstClean(job: RailJob): boolean {
  const schedule = job.schedule
  if (!job.scheduleId || !schedule?.startDate) return false
  if (!isSameDay(new Date(job.date), new Date(schedule.startDate))) return false
  return !schedule.cadenceAnchor || isSameDay(new Date(schedule.cadenceAnchor), new Date(schedule.startDate))
}

export function isRailClean(job: RailJob): boolean {
  if (job.status === 'CANCELLED') return false
  return isOneOffClean(job) || Boolean(job.isTrial) || isFirstClean(job)
}
