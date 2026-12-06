/**
 * Client payments against the database (lib/client-payments.ts has the rules).
 *
 * Recording a payment writes the payment and how it was applied, and marks
 * paid every invoice it finishes. Removing one puts the invoices it had
 * finished back to sent. Both run in one transaction.
 */
import { Prisma } from '@prisma/client'
import { prisma } from './db'
import { isOpenInvoiceStatus } from './invoice-status'
import {
  cents, owedOn, planPayment, whoOwes, PAYMENT_METHODS,
  type ClientOwing, type OpenInvoice, type PaymentMethod, type Shortfall,
} from './client-payments'

type Tx = Prisma.TransactionClient
const TX = { maxWait: 10000, timeout: 30000 }

export class PaymentError extends Error {
  constructor(message: string, readonly status = 400, readonly needsChoice = false) {
    super(message)
    this.name = 'PaymentError'
  }
}

/**
 * Hold the invoices' rows until the transaction ends, so a second payment on
 * the same invoice waits and then sees what the first one saved. Without it,
 * two $1,000 payments on a $1,000 invoice were both saved (audit, Dec 5).
 * Sorted, so two payments on the same invoices can't deadlock.
 */
export async function lockInvoices(db: Tx | typeof prisma, invoiceIds: readonly string[]): Promise<void> {
  if (invoiceIds.length === 0) return
  await db.$queryRaw`SELECT id FROM "invoices" WHERE id IN (${Prisma.join([...invoiceIds])}) ORDER BY id FOR UPDATE`
}

/** Money and fees applied to each invoice so far. */
export async function appliedByInvoice(db: Tx | typeof prisma, invoiceIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  if (invoiceIds.length === 0) return out
  const rows = await db.clientPaymentApplication.groupBy({
    by: ['invoiceId'],
    where: { invoiceId: { in: [...invoiceIds] } },
    _sum: { amount: true, fee: true },
  })
  for (const r of rows) out.set(r.invoiceId, cents((r._sum.amount ?? 0) + (r._sum.fee ?? 0)))
  return out
}

export interface RecordPaymentInput {
  clientId: string
  amount: number
  /** "yyyy-MM-dd", the day the money arrived. */
  receivedOn: string
  method: PaymentMethod
  reference?: string | null
  notes?: string | null
  invoiceIds: string[]
  shortfall?: Shortfall
}

export interface RecordedPayment {
  paymentId: string
  fee: number
  stillOwed: number
  paidInvoiceIds: string[]
  applications: { invoiceId: string; invoiceNumber: string; amount: number; fee: number; owedAfter: number }[]
}

export async function recordClientPayment(input: RecordPaymentInput): Promise<RecordedPayment> {
  if (!PAYMENT_METHODS.includes(input.method)) throw new PaymentError('Pick how it was paid.')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.receivedOn)) throw new PaymentError('Pick the day it was received.')
  const receivedAt = new Date(`${input.receivedOn}T12:00:00.000Z`)
  const ids = [...new Set(input.invoiceIds)]
  if (ids.length === 0) throw new PaymentError('Pick the invoice this payment is for.')

  return prisma.$transaction(async (tx) => {
    await lockInvoices(tx, ids)
    const invoices = await tx.invoice.findMany({
      where: { id: { in: ids } },
      select: { id: true, clientId: true, invoiceNumber: true, totalAmount: true, status: true, dateDue: true, dateSent: true },
    })
    if (invoices.length !== ids.length) throw new PaymentError('One of those invoices no longer exists.', 404)
    for (const inv of invoices) {
      if (inv.clientId !== input.clientId) throw new PaymentError(`Invoice ${inv.invoiceNumber} belongs to another client.`)
      if (inv.status === 'PAID') throw new PaymentError(`Invoice ${inv.invoiceNumber} is already paid.`, 409)
      if (!isOpenInvoiceStatus(inv.status)) throw new PaymentError(`Invoice ${inv.invoiceNumber} has not been sent yet, so it can't take a payment.`, 409)
    }
    const applied = await appliedByInvoice(tx, ids)
    const open: OpenInvoice[] = invoices.map(i => ({
      id: i.id, invoiceNumber: i.invoiceNumber, total: i.totalAmount, applied: applied.get(i.id) ?? 0, dateDue: i.dateDue, dateSent: i.dateSent,
    }))
    const plan = planPayment(input.amount, open, input.shortfall)
    if (!plan.ok) throw new PaymentError(plan.problem, 400, !!plan.needsChoice)

    const payment = await tx.clientPayment.create({
      data: {
        clientId: input.clientId,
        amount: cents(input.amount),
        fee: plan.fee,
        receivedAt,
        method: input.method,
        reference: input.reference?.trim() || null,
        notes: input.notes?.trim() || null,
        source: 'RECORDED',
        applications: { create: plan.applications.map(a => ({ invoiceId: a.invoiceId, amount: a.amount, fee: a.fee })) },
      },
    })

    const paidInvoiceIds = plan.applications.filter(a => a.owedAfter <= 0).map(a => a.invoiceId)
    if (paidInvoiceIds.length > 0) {
      await tx.invoice.updateMany({
        where: { id: { in: paidInvoiceIds } },
        data: {
          status: 'PAID',
          datePaid: receivedAt,
          paymentReceivedAt: receivedAt,
          paymentMethod: input.method,
          paymentNotes: plan.fee > 0 ? 'Paid in full, a fee was taken out' : 'Paid',
          ...(input.reference?.trim() ? { paymentTransactionId: input.reference.trim() } : {}),
          clearingSince: null,
        },
      })
    }
    const numberOf = new Map(invoices.map(i => [i.id, i.invoiceNumber]))
    return {
      paymentId: payment.id,
      fee: plan.fee,
      stillOwed: plan.stillOwed,
      paidInvoiceIds,
      applications: plan.applications.map(a => ({ ...a, invoiceNumber: numberOf.get(a.invoiceId) ?? '' })),
    }
  }, TX)
}

/**
 * Remove a payment recorded by mistake. The invoices it had finished go back
 * to sent, owing what they owed before it.
 */
export async function removeClientPayment(paymentId: string): Promise<{ reopenedInvoiceIds: string[] }> {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.clientPayment.findUnique({ where: { id: paymentId }, include: { applications: true } })
    if (!payment) throw new PaymentError('Payment not found', 404)
    const invoiceIds = payment.applications.map(a => a.invoiceId)
    await lockInvoices(tx, invoiceIds)
    await tx.clientPayment.delete({ where: { id: paymentId } })
    return { reopenedInvoiceIds: await reopenUnderpaid(tx, invoiceIds) }
  }, TX)
}

/** Paid invoices that now owe money go back to sent. */
async function reopenUnderpaid(tx: Tx, invoiceIds: readonly string[]): Promise<string[]> {
  if (invoiceIds.length === 0) return []
  const invoices = await tx.invoice.findMany({
    where: { id: { in: [...invoiceIds] }, status: 'PAID' },
    select: { id: true, totalAmount: true },
  })
  const applied = await appliedByInvoice(tx, invoices.map(i => i.id))
  const reopen = invoices.filter(i => owedOn({ total: i.totalAmount, applied: applied.get(i.id) ?? 0 }) > 0).map(i => i.id)
  if (reopen.length > 0) {
    await tx.invoice.updateMany({
      where: { id: { in: reopen } },
      data: { status: 'SENT', datePaid: null, paymentReceivedAt: null, paymentMethod: null, paymentNotes: null, paymentTransactionId: null },
    })
  }
  return reopen
}

/**
 * The one-click "mark paid" (and a confirmed Zelle match) as a payment record:
 * whatever the invoice still owed arrives as one payment, so every paid
 * invoice has its payment (rule 23). Called by markInvoicePaid.
 */
export async function recordMarkPaidPayment(
  db: Tx | typeof prisma,
  invoice: { id: string; clientId: string; totalAmount: number },
  opts: { method?: string; reference?: string | null; receivedAt: Date; notes?: string | null },
): Promise<void> {
  const applied = (await appliedByInvoice(db, [invoice.id])).get(invoice.id) ?? 0
  const owed = owedOn({ total: invoice.totalAmount, applied })
  if (owed <= 0) return
  await db.clientPayment.create({
    data: {
      clientId: invoice.clientId,
      amount: owed,
      fee: 0,
      receivedAt: opts.receivedAt,
      method: opts.method || 'MANUAL',
      reference: opts.reference || null,
      notes: opts.notes || null,
      source: 'MARK_PAID',
      applications: { create: [{ invoiceId: invoice.id, amount: owed, fee: 0 }] },
    },
  })
}

/**
 * Undoing a one-click "mark paid" removes the payment it made. Returns what
 * the invoice owes afterwards: zero means recorded payments still cover it.
 */
export async function removeMarkPaidPayments(db: Tx | typeof prisma, invoice: { id: string; totalAmount: number }): Promise<number> {
  const made = await db.clientPayment.findMany({
    where: { source: 'MARK_PAID', applications: { some: { invoiceId: invoice.id } } },
    select: { id: true },
  })
  if (made.length > 0) await db.clientPayment.deleteMany({ where: { id: { in: made.map(p => p.id) } } })
  const applied = (await appliedByInvoice(db, [invoice.id])).get(invoice.id) ?? 0
  return owedOn({ total: invoice.totalAmount, applied })
}

/** The "who owes us" list, from every sent invoice that still owes money. */
export async function clientsOwing(today: Date = new Date()): Promise<{ clients: ClientOwing[]; total: number }> {
  const invoices = await prisma.invoice.findMany({
    where: { status: { in: ['SENT', 'OVERDUE'] } },
    select: {
      id: true, invoiceNumber: true, totalAmount: true, dateDue: true, dateSent: true,
      client: { select: { id: true, name: true } },
      paymentApplications: { select: { amount: true, fee: true } },
    },
  })
  const clients = whoOwes(invoices.map(i => ({
    id: i.id,
    invoiceNumber: i.invoiceNumber,
    total: i.totalAmount,
    applied: cents(i.paymentApplications.reduce((s, a) => s + a.amount + a.fee, 0)),
    dateDue: i.dateDue,
    dateSent: i.dateSent,
    clientId: i.client.id,
    clientName: i.client.name,
  })), today)
  return { clients, total: cents(clients.reduce((s, c) => s + c.owed, 0)) }
}

/** A client's payments, newest first, with the invoices each went to. */
export async function clientPayments(clientId: string) {
  const rows = await prisma.clientPayment.findMany({
    where: { clientId },
    orderBy: [{ receivedAt: 'desc' }, { createdAt: 'desc' }],
    include: { applications: { include: { invoice: { select: { invoiceNumber: true } } } } },
  })
  return rows.map(p => ({
    id: p.id,
    amount: p.amount,
    fee: p.fee,
    receivedAt: p.receivedAt.toISOString(),
    method: p.method,
    reference: p.reference,
    notes: p.notes,
    source: p.source,
    applications: p.applications.map(a => ({ invoiceId: a.invoiceId, invoiceNumber: a.invoice.invoiceNumber, amount: a.amount, fee: a.fee })),
  }))
}
