import { prisma } from '@/lib/db'
import { businessTodayKey } from '@/lib/business-time'

/**
 * The "second look" list (week 3 item 6): before Isabel sends a month's
 * invoices or pays cleaners, the month's past visits worth checking by eye.
 * Visits that were skipped, covered by a substitute, changed by hand, have an
 * unusual price, or carry extra cleaner pay. The app does not record WHEN a
 * visit was changed, so every visit changed by hand is listed; late changes
 * are among them. On the practice data that is a handful a month.
 */

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export interface SecondLookVisit {
  status: string
  clientRate: number
  subcontractorRate: number
  subcontractorId: string | null
  scheduleId: string | null
  cancellationFee: number | null
  clientCredit: number | null
  usualCleanerCut: number | null
  overrides: string[]
  cleanerName: string | null
  schedule: {
    subcontractorId: string | null
    defaultClientRate: number
    defaultSubcontractorRate: number
    usualCleanerName: string | null
  } | null
  /** Add-ons billed at $0: extra pay for the cleaner only (week 3 item 2). */
  cleanerExtras: Array<{ amount: number; reason: string }>
}

/** Why one visit is worth a second look; empty when it ran as scheduled. */
export function secondLookReasons(v: SecondLookVisit): string[] {
  const reasons: string[] = []
  const s = v.schedule
  if (v.status === 'CANCELLED') {
    const extras = [
      v.cancellationFee ? `fee ${money(v.cancellationFee)}, passed to the cleaner` : null,
      v.clientCredit ? `client credit ${money(v.clientCredit)}` : null,
      v.usualCleanerCut ? `${money(v.usualCleanerCut)} off the cleaner's month` : null,
    ].filter(Boolean)
    reasons.push(`Skipped${extras.length ? ` (${extras.join(', ')})` : ''}`)
  } else {
    if (!s) reasons.push(`One-off clean at ${money(v.clientRate)}`)
    if (s && v.subcontractorId !== s.subcontractorId) {
      reasons.push(`Covered by ${v.cleanerName ?? 'no cleaner'}${s.usualCleanerName ? ` instead of ${s.usualCleanerName}` : ''}`)
    }
    if (s && v.clientRate !== s.defaultClientRate) {
      reasons.push(`Client price ${money(v.clientRate)} (usually ${money(s.defaultClientRate)})`)
    }
    if (s && v.subcontractorRate !== s.defaultSubcontractorRate) {
      reasons.push(`Cleaner pay ${money(v.subcontractorRate)} (usually ${money(s.defaultSubcontractorRate)})`)
    }
    if (v.usualCleanerCut) reasons.push(`${money(v.usualCleanerCut)} off the usual cleaner's month`)
  }
  for (const extra of v.cleanerExtras) {
    reasons.push(`Extra cleaner pay ${money(extra.amount)}${extra.reason ? `: ${extra.reason}` : ''}`)
  }
  const moved = v.overrides.includes('date')
  const retimed = v.overrides.includes('time')
  if (moved) reasons.push('Moved to another day')
  else if (retimed) reasons.push('New time')
  return reasons
}

export interface SecondLookItem {
  jobId: string
  date: string
  clientId: string
  clientName: string
  locationName: string
  cleanerName: string | null
  reasons: string[]
  invoiced: boolean
  cleanerPaid: boolean
}

/** The month's past visits (up to today in Los Angeles) worth a second look. */
export async function secondLookList(month: string, now: Date = new Date()): Promise<SecondLookItem[]> {
  const [y, m] = month.split('-').map(Number)
  const today = businessTodayKey(now)
  const lastDay = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
  const end = lastDay < today ? lastDay : today
  if (end < `${month}-01`) return []

  const jobs = await prisma.job.findMany({
    where: { date: { gte: new Date(`${month}-01T00:00:00.000Z`), lte: new Date(`${end}T23:59:59.999Z`) } },
    select: {
      id: true, date: true, status: true, clientRate: true, subcontractorRate: true, subcontractorId: true,
      scheduleId: true, cancellationFee: true, clientCredit: true, usualCleanerCut: true, overrides: true,
      invoiced: true, subcontractorPaid: true,
      subcontractor: { select: { name: true } },
      location: { select: { name: true, client: { select: { id: true, name: true } } } },
      schedule: {
        select: {
          subcontractorId: true, defaultClientRate: true, defaultSubcontractorRate: true,
          subcontractor: { select: { name: true } },
        },
      },
      addOnServices: { where: { clientRate: 0 }, select: { subcontractorRate: true, description: true } },
    },
    orderBy: { date: 'asc' },
  })

  return jobs.flatMap((job): SecondLookItem[] => {
    const reasons = secondLookReasons({
      ...job,
      cleanerName: job.subcontractor?.name ?? null,
      schedule: job.schedule
        ? { ...job.schedule, usualCleanerName: job.schedule.subcontractor?.name ?? null }
        : null,
      cleanerExtras: job.addOnServices
        .filter(a => a.subcontractorRate > 0)
        .map(a => ({ amount: a.subcontractorRate, reason: a.description })),
    })
    if (reasons.length === 0) return []
    return [{
      jobId: job.id,
      date: job.date.toISOString().slice(0, 10),
      clientId: job.location.client.id,
      clientName: job.location.client.name,
      locationName: job.location.name,
      cleanerName: job.subcontractor?.name ?? null,
      reasons,
      invoiced: job.invoiced,
      cleanerPaid: job.subcontractorPaid,
    }]
  })
}
