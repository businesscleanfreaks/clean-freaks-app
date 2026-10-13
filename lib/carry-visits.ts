import type { Prisma } from '@prisma/client'
import { hasFinalInvoice } from './invoice-status'
import { ONE_OFF_COUNTS, hasOneOffChange } from './visit-overrides'

/**
 * Splitting a schedule (a change going forward, or the restart after a break)
 * ends the old interval and starts a new one. Visits are identified by
 * (schedule, day), so the new interval only sees its own visits: it used to
 * build a fresh visit on top of a skipped day, or next to one already on a
 * sent invoice, and the one-off changes on the old interval's future visits
 * were deleted with them (audit CF-03, CF-04).
 *
 * So before the new interval is built, its future visits are sorted out:
 *   - a visit with a one-off change, or a skip, MOVES to the new interval. It
 *     keeps its changes, and the new interval does not build another one that
 *     day. Its other facts then follow the new interval.
 *   - a visit already on a sent or paid invoice, or already paid to the
 *     cleaner, stays where it is (payments and invoices point at it), and its
 *     day is EXCLUDED from the new interval so it is not built twice.
 *   - any other visit is plain, and is left for the old interval's rebuild to
 *     remove, since the new interval builds its own.
 */

export interface CarryCandidate {
  id: string
  date: Date
  status: string
  overrides: string[]
  notes: string | null
  subcontractorPaid: boolean
  vendorPaid: boolean
  invoiceLineItems: Array<{ invoice: { status: string } }>
  _count: { addOnServices: number; consumables: number; invoiceReceipts: number }
}

export function planCarryForward(visits: readonly CarryCandidate[]) {
  const moveIds: string[] = []
  const holdDays: string[] = []
  for (const visit of visits) {
    if (visit.subcontractorPaid || visit.vendorPaid || hasFinalInvoice(visit.invoiceLineItems)) {
      holdDays.push(visit.date.toISOString().slice(0, 10))
      continue
    }
    if (visit.status === 'CANCELLED' || hasOneOffChange(visit)) moveIds.push(visit.id)
  }
  return { moveIds, holdDays }
}

/** Days added to a schedule's excluded list, without duplicates. */
export function withExcludedDays(excludedDates: string | null, days: readonly string[]): string | null {
  if (days.length === 0) return excludedDates
  const current: string[] = excludedDates ? JSON.parse(excludedDates) : []
  return JSON.stringify(Array.from(new Set([...current, ...days])).sort())
}

/**
 * Move the old interval's visits from `fromDay` on into the new interval, as
 * described above. Call inside the split's transaction, after the new
 * schedule exists and before either interval is rebuilt.
 */
export async function carryVisitsForward(
  tx: Prisma.TransactionClient,
  fromScheduleId: string,
  toScheduleId: string,
  fromDay: Date,
) {
  const visits = await tx.job.findMany({
    where: { scheduleId: fromScheduleId, date: { gte: fromDay } },
    select: {
      id: true,
      date: true,
      status: true,
      overrides: true,
      notes: true,
      subcontractorPaid: true,
      vendorPaid: true,
      invoiceLineItems: { select: { invoice: { select: { status: true } } } },
      _count: ONE_OFF_COUNTS,
    },
  })
  const { moveIds, holdDays } = planCarryForward(visits)

  if (moveIds.length > 0) {
    await tx.job.updateMany({ where: { id: { in: moveIds } }, data: { scheduleId: toScheduleId } })
  }
  if (holdDays.length > 0) {
    const target = await tx.schedule.findUniqueOrThrow({ where: { id: toScheduleId }, select: { excludedDates: true } })
    await tx.schedule.update({
      where: { id: toScheduleId },
      data: { excludedDates: withExcludedDays(target.excludedDates, holdDays) },
    })
  }
  return { moved: moveIds.length, heldDays: holdDays }
}
