/**
 * The invoices that bill a flat-rate visit's month.
 *
 * A flat invoice has one "Monthly Cleaning" line for the month, linked to no
 * visit. What it bills is recorded as coverage instead (lib/invoice-coverage.ts:
 * the service's billing group and the month). The pay screens judged "has the
 * client paid?" only from invoice lines linked to visits, so a flat client
 * never counted as paid (audit, Dec 5):
 *   - Josh's over-$2,600 hold never lifted (Dordick DTLA, Everybody Gym),
 *   - "Client paid us?" on the Cleaners page read "0 of N",
 *   - a cleaner paid "after the client pays" never became payable, and
 *     "Mark client paid" on To-do found no invoice to mark.
 *
 * withFlatMonthInvoices gives each flat-rate visit those invoices as extra
 * lines, in the shape the pay code already reads, so every rule built on a
 * visit's invoice lines sees them. VOID invoices are left out: they bill
 * nothing.
 */
import { prisma } from './db'
import { flatBillingGroups } from './flat-rate-groups'
import { monthOf } from './invoice-coverage'

interface InvoiceRef { id: string; status: string }

export interface PayJob {
  locationId: string
  date: Date
  scheduleId: string | null
  invoiced?: boolean
  schedule?: { clientPayType?: string | null } | null
  invoiceLineItems: Array<{ invoice: { id?: string; status: string } }>
}

const isFlat = (job: PayJob) => !!job.scheduleId && job.schedule?.clientPayType === 'FLAT_RATE'

/**
 * Pure: add to each flat-rate job the invoices covering its billing group's
 * month. `groupOf` maps a schedule to its billing group; `covering` maps
 * "<group>|<yyyy-MM>" to the invoices that billed that month.
 */
export function attachFlatMonthInvoices<J extends PayJob>(
  jobs: J[],
  groupOf: ReadonlyMap<string, string>,
  covering: ReadonlyMap<string, InvoiceRef[]>,
): J[] {
  return jobs.map(job => {
    if (!isFlat(job)) return job
    const group = groupOf.get(job.scheduleId!) ?? job.scheduleId!
    const invoices = covering.get(`${group}|${monthOf(job.date)}`) ?? []
    const have = new Set(job.invoiceLineItems.map(li => li.invoice.id).filter(Boolean))
    const extra = invoices.filter(inv => !have.has(inv.id))
    if (extra.length === 0) return job
    return {
      ...job,
      // A billed flat month is invoiced work, whatever the visit's own flag says.
      ...('invoiced' in job ? { invoiced: true } : {}),
      invoiceLineItems: [...job.invoiceLineItems, ...extra.map(invoice => ({ invoice }))] as J['invoiceLineItems'],
    }
  })
}

/** The same, reading the billing groups and coverage from the database. */
export async function withFlatMonthInvoices<J extends PayJob>(jobs: J[]): Promise<J[]> {
  const flatJobs = jobs.filter(isFlat)
  if (flatJobs.length === 0) return jobs

  // Billing groups exactly as invoice creation records them (app/api/invoices/route.ts):
  // the active flat-rate schedules at each location.
  const locationIds = [...new Set(flatJobs.map(j => j.locationId))]
  const flatSchedules = await prisma.schedule.findMany({
    where: { locationId: { in: locationIds }, isActive: true, clientPayType: 'FLAT_RATE' },
    select: {
      id: true, locationId: true, startDate: true, endDate: true, cadenceAnchor: true, pauseFrom: true, pauseTo: true,
      frequency: true, daysOfWeek: true, monthlyPattern: true, customDates: true, defaultClientRate: true,
    },
  })
  const groupOf = new Map<string, string>()
  for (const locationId of locationIds) {
    for (const [id, group] of flatBillingGroups(flatSchedules.filter(s => s.locationId === locationId))) groupOf.set(id, group)
  }

  const groups = [...new Set(flatJobs.map(j => groupOf.get(j.scheduleId!) ?? j.scheduleId!))]
  const months = [...new Set(flatJobs.map(j => monthOf(j.date)))]
  const rows = await prisma.invoiceCoverage.findMany({
    where: { kind: 'FLAT_MONTH', scheduleId: { in: groups }, month: { in: months }, invoice: { status: { not: 'VOID' } } },
    select: { scheduleId: true, month: true, invoice: { select: { id: true, status: true } } },
  })
  const covering = new Map<string, InvoiceRef[]>()
  for (const row of rows) {
    const key = `${row.scheduleId}|${row.month}`
    covering.set(key, [...(covering.get(key) ?? []), row.invoice])
  }
  return attachFlatMonthInvoices(jobs, groupOf, covering)
}
