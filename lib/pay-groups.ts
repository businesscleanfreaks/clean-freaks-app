/**
 * Flat cleaner pay, grouped the way invoices group flat billing.
 *
 * A pause or a change made going forward splits one flat-paid service into
 * several schedule rows. Payables and the payment record treated each row as
 * its own month, so the cleaner was owed, and paid, the month twice (audit
 * #6). Invoicing already joined the halves (lib/flat-rate-groups.ts); this
 * gives pay the same answer, and says which of those months are already paid.
 *
 * Every flat-paid schedule at the location counts, stopped or not, so a split
 * made before the old row was kept active still joins up.
 */

import { prisma } from '@/lib/db'
import { flatBillingGroups } from '@/lib/flat-rate-groups'

/** scheduleId → the pay group it belongs to, for flat-paid schedules at these locations. */
export async function flatPayGroups(locationIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(locationIds)]
  if (ids.length === 0) return new Map()
  const schedules = await prisma.schedule.findMany({
    where: { locationId: { in: ids }, subcontractorPayType: 'FLAT_RATE' },
    select: {
      id: true, locationId: true, startDate: true, endDate: true, cadenceAnchor: true, pauseFrom: true, pauseTo: true,
      frequency: true, daysOfWeek: true, monthlyPattern: true, customDates: true, defaultClientRate: true,
    },
  })
  const out = new Map<string, string>()
  for (const locationId of ids) {
    flatBillingGroups(schedules.filter(s => s.locationId === locationId)).forEach((group, scheduleId) => out.set(scheduleId, group))
  }
  return out
}

/** Flat months already paid, as "<pay group>:<yyyy-MM>". */
export async function settledFlatMonths(groupIds: readonly string[]): Promise<Set<string>> {
  const ids = [...new Set(groupIds)]
  if (ids.length === 0) return new Set()
  const coverage = await prisma.subcontractorPaymentCoverage.findMany({
    where: { kind: 'SCHEDULE_MONTH', scheduleId: { in: ids } },
    select: { scheduleId: true, period: true },
  })
  return new Set(coverage.map(c => `${c.scheduleId}:${c.period}`))
}
