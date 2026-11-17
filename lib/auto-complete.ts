/**
 * Which past "scheduled" visits the nightly job marks done.
 *
 * It marked every past scheduled visit on an active schedule, with no check
 * of the schedule's end date, its pause or the client: visits left after an
 * end date, inside a pause, or for a client who had stopped all became "done"
 * cleans that never happened, and the To-do then asked to pay for them (Josh's
 * audit #8: Natally, Knox, Octavia, Souzi). Week 3 replaces nightly marking
 * altogether; until then it only marks a visit the schedule still covers.
 *
 * Pure: no Prisma, no clock.
 */

export interface PastVisit {
  date: Date
  clientActive: boolean
  /** Null for a one-off job. */
  schedule: { isActive: boolean; endDate: Date | null; pauseFrom: Date | null; pauseTo: Date | null; pauseKind?: string | null } | null
}

const day = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())

export function completesTonight(visit: PastVisit): boolean {
  const s = visit.schedule
  // A client stopped with a date (lib/pause.ts) has the stop on each service
  // as a pause, which the checks below already honour: their cleans before
  // the stop day are real and still get marked. Any other inactive client
  // (stopped before stops had dates) completes nothing.
  if (!visit.clientActive && s?.pauseKind !== 'CLIENT_STOP') return false
  if (!s) return true // a one-off job
  if (!s.isActive) return false
  const d = day(visit.date)
  if (s.endDate && d > day(s.endDate)) return false
  if (s.pauseFrom && d >= day(s.pauseFrom) && (!s.pauseTo || d <= day(s.pauseTo))) return false
  return true
}
