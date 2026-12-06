/**
 * Audit, Dec 5, finding 3: two payments saved at the same moment.
 *
 * Recording a payment read what the invoice still owed and then wrote the
 * payment, with nothing stopping a second request in between. Two $1,000
 * payments on a $1,000 invoice (a double click, or Josh and the Zelle match at
 * once) could both see $1,000 owed and both be saved: $2,000 recorded against
 * $1,000, and the "who owes us" totals off by $1,000.
 *
 * Each payment now locks its invoices first, so the second one waits, then
 * sees the invoice is paid.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { POST as recordRoute } from '@/app/api/client-payments/route'
import { POST as markPaid } from '@/app/api/invoices/[id]/mark-paid/route'

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const post = (b: unknown) => new Request('http://test', { method: 'POST', body: JSON.stringify(b) })

beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function sentInvoice() {
  const client = await prisma.client.create({ data: { name: 'Race Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const invoice = await prisma.invoice.create({
    data: { clientId: client.id, invoiceNumber: 'T-001', totalAmount: 1000, status: 'SENT', dateDue: noon('2026-11-10'), dateSent: noon('2026-11-01') },
  })
  return { clientId: client.id, invoiceId: invoice.id }
}
const record = (clientId: string, invoiceId: string) =>
  recordRoute(post({ clientId, amount: 1000, invoiceIds: [invoiceId], receivedOn: '2026-11-12', method: 'ZELLE' }))
const oneClick = (invoiceId: string) =>
  markPaid(post({ paymentMethod: 'ZELLE' }), { params: { id: invoiceId } })

/** Everything recorded against the invoice, money and fees. */
async function appliedTo(invoiceId: string) {
  const sum = await prisma.clientPaymentApplication.aggregate({ where: { invoiceId }, _sum: { amount: true, fee: true } })
  return (sum._sum.amount ?? 0) + (sum._sum.fee ?? 0)
}

describe('two payments on one invoice at the same moment', () => {
  it('two $1,000 payments on a $1,000 invoice: one is saved, the other is refused', async () => {
    const { clientId, invoiceId } = await sentInvoice()
    const results = await Promise.all([record(clientId, invoiceId), record(clientId, invoiceId)])
    expect(results.map(r => r.status).sort()).toEqual([201, 409])
    expect(await prisma.clientPayment.count()).toBe(1)
    expect(await appliedTo(invoiceId)).toBe(1000)
  })

  it('"Mark paid" clicked twice records one payment', async () => {
    const { invoiceId } = await sentInvoice()
    const results = await Promise.all([oneClick(invoiceId), oneClick(invoiceId)])
    expect(results.map(r => r.status)).toEqual([200, 200])
    expect(await prisma.clientPayment.count()).toBe(1)
    expect(await appliedTo(invoiceId)).toBe(1000)
  })

  it('a recorded payment and "Mark paid" at once: the invoice is paid once', async () => {
    const { clientId, invoiceId } = await sentInvoice()
    await Promise.all([record(clientId, invoiceId), oneClick(invoiceId)])
    expect(await prisma.clientPayment.count()).toBe(1)
    expect(await appliedTo(invoiceId)).toBe(1000)
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).status).toBe('PAID')
  })
})
