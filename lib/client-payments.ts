/**
 * Client payments (business rules 23 and 24, checklist 6).
 *
 * Each real payment is one record, applied to one or more invoices. What an
 * invoice still owes is its total less what has been applied to it. A payment
 * that arrives smaller than what it covers is one of two things, and the
 * person recording it says which:
 *
 *   short  the client paid less; the rest is still owed
 *   fee    the client paid in full and a fee was taken out on the way
 *          (QuickBooks, a card). The invoice is paid; the fee is our cost.
 *
 * Pure: the database side is lib/client-payments-db.ts.
 */

export const PAYMENT_METHODS = ['ZELLE', 'QUICKBOOKS', 'MELIO', 'PORTAL', 'CHECK', 'ACH', 'OTHER'] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  ZELLE: 'Zelle',
  QUICKBOOKS: 'QuickBooks',
  MELIO: 'Melio',
  PORTAL: "Client's payment portal",
  CHECK: 'Check',
  ACH: 'ACH or bank transfer',
  OTHER: 'Other',
}

/** The proof that fits each way of paying (rule 24): never a Zelle number for a check. */
export const REFERENCE_LABELS: Record<PaymentMethod, string> = {
  ZELLE: 'Zelle confirmation number',
  QUICKBOOKS: 'QuickBooks payment reference',
  MELIO: 'Melio payment reference',
  PORTAL: 'Portal payment reference',
  CHECK: 'Check number',
  ACH: 'Bank reference',
  OTHER: 'Reference',
}

/** A label for a stored method, including ones older records used. */
export function methodLabel(method: string | null | undefined): string {
  if (!method) return 'Not recorded'
  if (method in PAYMENT_METHOD_LABELS) return PAYMENT_METHOD_LABELS[method as PaymentMethod]
  if (method === 'MANUAL') return 'Marked paid'
  if (method === 'BANK_TRANSFER') return 'ACH or bank transfer'
  return method.charAt(0) + method.slice(1).toLowerCase().replace(/_/g, ' ')
}

export const cents = (n: number) => Math.round(n * 100) / 100

export interface OpenInvoice {
  id: string
  invoiceNumber: string
  total: number
  /** Money and fees already applied to it. */
  applied: number
  dateDue: Date | string | null
  dateSent: Date | string | null
}

/** What an invoice still owes: its total less everything applied to it, never below zero. */
export function owedOn(invoice: Pick<OpenInvoice, 'total' | 'applied'>): number {
  return Math.max(0, cents(invoice.total - invoice.applied))
}

const time = (d: Date | string | null) => (d ? new Date(d).getTime() : Number.MAX_SAFE_INTEGER)

/** Oldest first: by due date, then the day it was sent, then its number. */
export function oldestFirst<T extends OpenInvoice>(invoices: readonly T[]): T[] {
  return [...invoices].sort((a, b) =>
    time(a.dateDue) - time(b.dateDue) || time(a.dateSent) - time(b.dateSent) || a.invoiceNumber.localeCompare(b.invoiceNumber))
}

export type Shortfall = 'short' | 'fee'

export interface PlannedApplication {
  invoiceId: string
  /** Money from this payment. */
  amount: number
  /** Fee counted as paid on this invoice. */
  fee: number
  /** What the invoice owes after this payment. */
  owedAfter: number
}

export type PaymentPlan =
  | { ok: true; applications: PlannedApplication[]; fee: number; stillOwed: number }
  | { ok: false; problem: string; needsChoice?: boolean }

const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' })

/**
 * Spread a payment over the invoices picked for it, oldest first.
 *
 * It may not be more than they owe (a payment has to land somewhere it can be
 * seen). When it is less, `shortfall` says whether the client paid short or a
 * fee was taken out; without it the plan asks for the choice.
 */
export function planPayment(amount: number, invoices: readonly OpenInvoice[], shortfall?: Shortfall): PaymentPlan {
  const received = cents(amount)
  if (!(received > 0)) return { ok: false, problem: 'Enter the amount received.' }
  const open = oldestFirst(invoices.filter(i => owedOn(i) > 0))
  if (open.length === 0) return { ok: false, problem: 'Pick at least one invoice that still owes money.' }

  const totalOwed = cents(open.reduce((s, i) => s + owedOn(i), 0))
  if (received > totalOwed) {
    return {
      ok: false,
      problem: `That is ${money(cents(received - totalOwed))} more than ${open.length === 1 ? 'this invoice owes' : 'these invoices owe'} (${money(totalOwed)}). Pick another invoice too, or check the amount.`,
    }
  }
  if (received < totalOwed && !shortfall) {
    return {
      ok: false,
      needsChoice: true,
      problem: `That is ${money(cents(totalOwed - received))} less than ${open.length === 1 ? 'the invoice' : 'these invoices'}. Was it short paid, or paid in full with a fee taken out?`,
    }
  }

  let left = received
  const applications: PlannedApplication[] = []
  for (const invoice of open) {
    const owed = owedOn(invoice)
    const pay = Math.min(owed, left)
    left = cents(left - pay)
    const gap = cents(owed - pay)
    const fee = shortfall === 'fee' ? gap : 0
    // A short payment leaves later invoices untouched: nothing is recorded against them.
    if (pay === 0 && fee === 0) continue
    applications.push({ invoiceId: invoice.id, amount: cents(pay), fee, owedAfter: cents(gap - fee) })
  }
  const fee = cents(applications.reduce((s, a) => s + a.fee, 0))
  return { ok: true, applications, fee, stillOwed: cents(totalOwed - received - fee) }
}

// ── Who owes us ─────────────────────────────────────────────────────────────

export interface OwedInvoice {
  id: string
  invoiceNumber: string
  total: number
  paid: number
  owed: number
  dateDue: string | null
  daysLate: number
}

export interface ClientOwing {
  clientId: string
  clientName: string
  owed: number
  invoices: OwedInvoice[]
}

/** Days past the due date, by calendar day; 0 when not due yet or no due date. */
export function daysLate(dateDue: Date | string | null, today: Date): number {
  if (!dateDue) return 0
  const due = new Date(dateDue)
  const a = Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate())
  const b = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())
  return Math.max(0, Math.round((b - a) / 86_400_000))
}

/**
 * The "who owes us" list: every client with a sent invoice that still owes
 * money, most owed first; each client's amount is the sum of its invoices'.
 */
export function whoOwes(
  invoices: readonly (OpenInvoice & { clientId: string; clientName: string })[],
  today: Date,
): ClientOwing[] {
  const byClient = new Map<string, ClientOwing>()
  for (const invoice of oldestFirst(invoices)) {
    const owed = owedOn(invoice)
    if (owed <= 0) continue
    const row = byClient.get(invoice.clientId) ?? { clientId: invoice.clientId, clientName: invoice.clientName, owed: 0, invoices: [] }
    row.invoices.push({
      id: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      total: cents(invoice.total),
      paid: cents(Math.min(invoice.total, invoice.applied)),
      owed,
      dateDue: invoice.dateDue ? new Date(invoice.dateDue).toISOString() : null,
      daysLate: daysLate(invoice.dateDue, today),
    })
    row.owed = cents(row.owed + owed)
    byClient.set(invoice.clientId, row)
  }
  return [...byClient.values()].sort((a, b) => b.owed - a.owed || a.clientName.localeCompare(b.clientName))
}
