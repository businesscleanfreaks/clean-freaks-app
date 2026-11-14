/**
 * What the ChatGPT connector can read (business rule 30, checklist 9).
 *
 * Every function here answers by calling the same data route the matching
 * screen uses, inside the read-only context, so ChatGPT reads the numbers the
 * screens show and can change nothing (lib/read-only-context.ts).
 *
 * Each answer is built field by field from a fixed list. Nothing is passed
 * through whole, so a field added to a route later does not reach ChatGPT
 * unless it is added here on purpose. Never included: passwords and login
 * sessions, connection keys and email credentials, W-9s and other cleaner
 * files, and how to get into a client's building (door and alarm codes).
 */
import { prisma } from '../db'
import { runReadOnly } from '../read-only-context'
import { businessToday, businessTodayKey } from '../business-time'
import { clientListDisplay } from '../client-listing'
import { methodLabel } from '../client-payments'
import { clientsOwing } from '../client-payments-db'
import { GET as dashboardRoute } from '@/app/api/dashboard/client-overview/route'
import { GET as visitsRoute } from '@/app/api/jobs/by-date-range/route'
import { GET as invoicesRoute } from '@/app/api/invoices/overview/route'
import { GET as cleanersRoute } from '@/app/api/cleaners/data/route'
import { GET as clientsRoute } from '@/app/api/clients/data/route'

export const CONNECTOR_NAME = 'ChatGPT (read only)'

export class ConnectorInputError extends Error {}

const day = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 10) : null)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : 0)
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
// Route answers are JSON; each field is checked as it is picked out below.
type Row = Record<string, any>

export function monthOrThis(month?: string | null): string {
  const m = month?.trim() || businessTodayKey().slice(0, 7)
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new ConnectorInputError('Give the month as YYYY-MM, for example 2026-11.')
  return m
}
function dayOr(value: string | null | undefined, fallback: string): string {
  const d = value?.trim() || fallback
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new ConnectorInputError('Give dates as YYYY-MM-DD, for example 2026-11-13.')
  return d
}

async function read<T>(call: () => Promise<Response>, what: string): Promise<T> {
  const res = await runReadOnly(CONNECTOR_NAME, call)
  if (!res.ok) throw new Error(`Could not read ${what} (${res.status}).`)
  return res.json() as Promise<T>
}

/** The dashboard for a month: totals, and each client's revenue, cleaner cost and visits. */
export async function dashboard(month?: string | null) {
  const m = monthOrThis(month)
  const [y, mo] = m.split('-').map(Number)
  const data = await read<Row>(() => dashboardRoute(new Request(`http://connector/dashboard?year=${y}&month=${mo - 1}`) as never), 'the dashboard')
  return {
    month: m,
    label: str(data.period?.label),
    // "actual" for a finished month, "projected" for one still under way or ahead.
    basis: str(data.period?.basis),
    totals: {
      revenue: num(data.totals?.periodRevenue),
      cleanerCost: num(data.totals?.periodCleanerCost),
      profit: num(data.totals?.periodProfit),
      visits: num(data.totals?.periodJobCount),
    },
    clients: (data.clients as Row[]).filter(Boolean).map(c => ({
      client: str(c.name),
      schedule: str(c.frequency),
      cleaner: str(c.cleanerAssigned),
      clientBilled: str(c.clientPayType),
      cleanerPaid: str(c.cleanerPayType),
      visits: num(c.periodJobCount),
      revenue: num(c.periodRevenue),
      cleanerCost: num(c.periodCleanerCost),
      profit: num(c.periodProfit),
    })),
  }
}

/** The schedule: every visit from one day to another (at most 62 days). */
export async function schedule(from?: string | null, to?: string | null) {
  const today = businessTodayKey()
  const start = dayOr(from, today)
  const end = dayOr(to, start)
  if (end < start) throw new ConnectorInputError('The last day is before the first.')
  if ((new Date(`${end}T12:00:00Z`).getTime() - new Date(`${start}T12:00:00Z`).getTime()) / 86_400_000 > 62) {
    throw new ConnectorInputError('Ask for at most 62 days at a time.')
  }
  const data = await read<{ jobs: Row[] }>(() => visitsRoute(new Request(`http://connector/visits?start=${start}&end=${end}`)), 'the schedule')
  return {
    from: start,
    to: end,
    visits: data.jobs.map(j => ({
      date: day(j.date),
      time: str(j.startTime) ?? (j.startWindowBegin ? `${j.startWindowBegin} to ${j.startWindowEnd ?? j.startWindowBegin}` : null),
      client: str(j.location?.client?.name),
      location: str(j.location?.name),
      cleaner: str(j.subcontractor?.name) ?? str(j.vendor?.name),
      // SCHEDULED, COMPLETED, or CANCELLED (a skipped visit).
      status: str(j.status),
      oneOff: !j.scheduleId,
      clientCharge: num(j.clientRate),
      cleanerPay: num(j.subcontractorRate),
      extras: ((j.addOnServices as Row[]) ?? []).map(a => ({ what: str(a.description), clientCharge: num(a.clientRate), cleanerPay: num(a.subcontractorRate) })),
      invoiced: !!j.invoiced,
      cleanerPaid: !!j.subcontractorPaid,
    })),
  }
}

/** The invoices created in a month, with what has been received and what is still owed. */
export async function invoices(month?: string | null) {
  const m = monthOrThis(month)
  const data = await read<Row>(() => invoicesRoute(new Request(`http://connector/invoices?period=${m}`)), 'the invoices')
  return {
    month: m,
    totals: {
      billed: num(data.stats?.billed),
      collected: num(data.stats?.collected),
      outstanding: num(data.stats?.outstanding),
      late: num(data.stats?.lateTotal),
      unpaidInvoices: num(data.stats?.unpaidCount),
    },
    invoices: (data.rows as Row[]).map(r => ({
      invoiceNumber: str(r.invoiceNumber),
      client: str(r.clientName),
      status: str(r.statusLabel) ?? str(r.ledgerStatus),
      type: str(r.kind),
      total: num(r.totalAmount),
      received: num(r.paid),
      owed: num(r.owed),
      due: day(r.dateDue),
      paidOn: day(r.datePaid),
      paidBy: r.paymentMethod ? methodLabel(r.paymentMethod) : null,
      daysLate: num(r.daysLate),
    })),
  }
}

/** Client payments received in a month, each with the invoices it went to. */
export async function payments(month?: string | null) {
  const m = monthOrThis(month)
  const [y, mo] = m.split('-').map(Number)
  const rows = await runReadOnly(CONNECTOR_NAME, () => prisma.clientPayment.findMany({
    where: { receivedAt: { gte: new Date(Date.UTC(y, mo - 1, 1)), lt: new Date(Date.UTC(y, mo, 1)) } },
    orderBy: { receivedAt: 'asc' },
    select: {
      amount: true, fee: true, receivedAt: true, method: true, reference: true, notes: true,
      client: { select: { name: true } },
      applications: { select: { amount: true, fee: true, invoice: { select: { invoiceNumber: true } } } },
    },
  }))
  return {
    month: m,
    total: num(rows.reduce((s, p) => s + p.amount, 0)),
    fees: num(rows.reduce((s, p) => s + p.fee, 0)),
    payments: rows.map(p => ({
      date: p.receivedAt.toISOString().slice(0, 10),
      client: p.client.name,
      amount: num(p.amount),
      fee: num(p.fee),
      paidBy: methodLabel(p.method),
      reference: str(p.reference),
      note: str(p.notes),
      appliedTo: p.applications.map(a => ({ invoiceNumber: a.invoice.invoiceNumber, amount: num(a.amount), fee: num(a.fee) })),
    })),
  }
}

/** Who owes us: every client with a sent invoice that still owes money. */
export async function whoOwes() {
  const data = await runReadOnly(CONNECTOR_NAME, () => clientsOwing(businessToday()))
  return {
    total: data.total,
    clients: data.clients.map(c => ({
      client: c.clientName,
      owed: c.owed,
      invoices: c.invoices.map(i => ({ invoiceNumber: i.invoiceNumber, total: i.total, received: i.paid, owed: i.owed, due: day(i.dateDue), daysLate: i.daysLate })),
    })),
  }
}

/** Cleaner pay for a month: what each cleaner is owed by account, and what has been paid. */
export async function cleanerPay(month?: string | null) {
  const m = monthOrThis(month)
  const data = await read<Row>(() => cleanersRoute(new Request(`http://connector/cleaners?period=${m}`)), 'cleaner pay')
  const person = (c: Row) => ({
    name: str(c.name),
    readyToPay: num(c.readyNow),
    stillOwed: num(c.stillOwed),
    unpaidVisits: num(c.unpaidJobs),
    accounts: ((c.accounts as Row[]) ?? []).map(a => ({
      client: str(a.clientName),
      location: str(a.locationName),
      // FLAT_RATE (one amount for the month) or PER_CLEAN.
      payType: str(a.payType),
      owed: num(a.owed),
      visits: ((a.jobs as Row[]) ?? []).length,
      clientHasPaid: !!a.clientHasPaid,
    })),
  })
  return {
    month: m,
    totals: {
      readyToPay: num(data.totals?.readyNow),
      stillOwed: num(data.totals?.stillOwed),
      unpaidVisits: num(data.totals?.unpaidJobs),
      paidSoFar: num(data.totals?.paidSoFar),
    },
    cleaners: ((data.cleaners as Row[]) ?? []).map(person),
    vendors: ((data.vendors as Row[]) ?? []).map(person),
    paymentsMade: ((data.payments as Row[]) ?? []).map(p => ({ date: day(p.date), to: str(p.name), amount: num(p.amount), detail: str(p.detail) })),
  }
}

/** Every client: status, schedule, rate, next and last visit, and this month's money. */
export async function clients() {
  const data = await read<Row[]>(() => (clientsRoute as unknown as () => Promise<Response>)(), 'the clients')
  const today = businessToday()
  return {
    clients: data.map(c => {
      const facts = c.listing?.facts
      const shown = facts ? clientListDisplay(facts, today, c.listing.month) : null
      return {
        id: str(c.id),
        client: str(c.name),
        status: shown?.statusLabel ?? (c.isActive ? 'Active' : 'Inactive'),
        schedule: str(facts?.scheduleText),
        // FLAT_RATE (a monthly amount) or PER_CLEAN.
        billed: str(facts?.payType),
        rate: facts?.rate == null ? null : num(facts.rate),
        cleaner: str(c.listing?.cleaner),
        locations: ((c.locations as Row[]) ?? []).map(l => ({ name: str(l.name), address: str(l.address) })),
        nextVisit: day(facts?.nextVisit),
        lastVisit: day(facts?.lastVisit),
        thisMonth: { revenue: num(c.listing?.month?.revenue), cleanerCost: num(c.listing?.month?.cleanerCost), visits: num(c.listing?.month?.jobCount) },
      }
    }),
  }
}
