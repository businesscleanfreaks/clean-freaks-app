/**
 * Which invoices bill a visit, and whether the client has paid for it.
 *
 * One rule for every pay screen (audit, Dec 8). The screens each worked it
 * out from the invoice lines they had loaded, three ways: one line PAID
 * (the cadence), every line PAID (To-do's over-$2,600 hold, the Cleaners
 * page), and flat months only where a screen remembered to add them. Lines
 * of VOID invoices counted too, and a preview is saved as a VOID invoice
 * with its lines still on the visits, so an abandoned preview kept the hold
 * on for good.
 *
 * A visit is billed by a live (not VOID) invoice that has a line for it, or
 * that covers its flat-rate month: a flat invoice bills the month with one
 * line linked to no visit, and records what it covers in invoice_coverage
 * (lib/invoice-coverage.ts), by the service's billing group
 * (lib/flat-rate-groups.ts) as invoice creation records it.
 *
 * The client has paid for a set of visits when at least one live invoice
 * bills them and every one of those is PAID. A part-paid invoice is not paid.
 */
import { prisma } from './db'
import { flatBillingGroups } from './flat-rate-groups'
import { monthOf } from './invoice-coverage'
import { isOpenInvoiceStatus } from './invoice-status'

export interface BillableVisit {
  id: string
  locationId: string
  date: Date
  scheduleId: string | null
  schedule?: { clientPayType?: string | null } | null
}

export interface BillingInvoice { id: string; status: string }

export interface VisitBilling {
  /** The live invoices billing any of these visits. */
  invoices(visitIds: Iterable<string>): BillingInvoice[]
  /** Billed by at least one live invoice, and all of them PAID. */
  clientPaid(visitIds: Iterable<string>): boolean
  /** The sent invoices still owed, for "Mark client paid". */
  openInvoiceIds(visitIds: Iterable<string>): string[]
}

const isFlat = (visit: BillableVisit) => !!visit.scheduleId && visit.schedule?.clientPayType === 'FLAT_RATE'

/** Pure: the answers, from each visit's live invoices. */
export function billingFrom(invoicesByVisit: ReadonlyMap<string, ReadonlyMap<string, string>>): VisitBilling {
  const invoices = (visitIds: Iterable<string>) => {
    const out = new Map<string, string>()
    for (const id of visitIds) for (const [invoiceId, status] of invoicesByVisit.get(id) ?? []) out.set(invoiceId, status)
    return [...out].map(([id, status]) => ({ id, status }))
  }
  return {
    invoices,
    clientPaid: (visitIds) => {
      const live = invoices(visitIds)
      return live.length > 0 && live.every(invoice => invoice.status === 'PAID')
    },
    openInvoiceIds: (visitIds) => invoices(visitIds).filter(invoice => isOpenInvoiceStatus(invoice.status)).map(invoice => invoice.id),
  }
}

/** Reads the visits' invoice lines and their flat months' coverage. */
export async function visitBilling(visits: readonly BillableVisit[]): Promise<VisitBilling> {
  const byVisit = new Map<string, Map<string, string>>()
  const add = (visitId: string, invoice: BillingInvoice) => {
    const map = byVisit.get(visitId) ?? new Map<string, string>()
    map.set(invoice.id, invoice.status)
    byVisit.set(visitId, map)
  }
  if (visits.length === 0) return billingFrom(byVisit)

  const lines = await prisma.invoiceLineItem.findMany({
    where: { jobId: { in: visits.map(v => v.id) }, invoice: { status: { not: 'VOID' } } },
    select: { jobId: true, invoice: { select: { id: true, status: true } } },
  })
  for (const line of lines) if (line.jobId) add(line.jobId, line.invoice)

  const flat = visits.filter(isFlat)
  if (flat.length > 0) {
    // Billing groups exactly as invoice creation records them (app/api/invoices/route.ts):
    // the active flat-rate schedules at each location.
    const locationIds = [...new Set(flat.map(v => v.locationId))]
    const schedules = await prisma.schedule.findMany({
      where: { locationId: { in: locationIds }, isActive: true, clientPayType: 'FLAT_RATE' },
      select: {
        id: true, locationId: true, startDate: true, endDate: true, cadenceAnchor: true, pauseFrom: true, pauseTo: true,
        frequency: true, daysOfWeek: true, monthlyPattern: true, customDates: true, defaultClientRate: true,
      },
    })
    const groupOf = new Map<string, string>()
    for (const locationId of locationIds) {
      for (const [id, group] of flatBillingGroups(schedules.filter(s => s.locationId === locationId))) groupOf.set(id, group)
    }
    const group = (visit: BillableVisit) => groupOf.get(visit.scheduleId!) ?? visit.scheduleId!
    const coverage = await prisma.invoiceCoverage.findMany({
      where: {
        kind: 'FLAT_MONTH',
        scheduleId: { in: [...new Set(flat.map(group))] },
        month: { in: [...new Set(flat.map(v => monthOf(v.date)))] },
        invoice: { status: { not: 'VOID' } },
      },
      select: { scheduleId: true, month: true, invoice: { select: { id: true, status: true } } },
    })
    const covering = new Map<string, BillingInvoice[]>()
    for (const row of coverage) {
      const key = `${row.scheduleId}|${row.month}`
      covering.set(key, [...(covering.get(key) ?? []), row.invoice])
    }
    for (const visit of flat) {
      for (const invoice of covering.get(`${group(visit)}|${monthOf(visit.date)}`) ?? []) add(visit.id, invoice)
    }
  }
  return billingFrom(byVisit)
}
