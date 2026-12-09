import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { POST as recordRoute, GET as listRoute } from '@/app/api/client-payments/route'
import { DELETE as removeRoute } from '@/app/api/client-payments/[id]/route'
import { GET as owedRoute } from '@/app/api/client-payments/owed/route'
import { POST as markPaid, DELETE as undoMarkPaid } from '@/app/api/invoices/[id]/mark-paid/route'
import { GET as clientRoute } from '@/app/api/clients/[id]/route'
import { billingStatus } from '@/lib/client-profile'

/**
 * Josh's sign-off checklist, section 6: client payments. Each `describe` is
 * one line of the checklist; the last block is what keeps the records honest.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const post = (b: unknown) => new Request('http://test', { method: 'POST', body: JSON.stringify(b) })
let n = 0

beforeEach(async () => {
  await resetDb()
  n = 0
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function client(name: string) {
  return prisma.client.create({ data: { name, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
}
async function invoice(clientId: string, total: number, due: string, status = 'SENT') {
  n++
  return prisma.invoice.create({
    data: {
      clientId, invoiceNumber: `T-${String(n).padStart(3, '0')}`, totalAmount: total, status,
      dateDue: noon(due), dateSent: status === 'DRAFT' ? null : noon('2026-11-01'),
    },
  })
}
async function pay(body: Record<string, unknown>) {
  const res = await recordRoute(post({ receivedOn: '2026-11-12', method: 'ZELLE', ...body }))
  return { status: res.status, body: await res.json() }
}
async function owes() {
  const body = await (await owedRoute()).json()
  return { total: body.total as number, byClient: Object.fromEntries(body.clients.map((c: { clientName: string; owed: number }) => [c.clientName, c.owed])) as Record<string, number>, clients: body.clients }
}
const statusOf = async (id: string) => (await prisma.invoice.findUniqueOrThrow({ where: { id } })).status

describe('full payment: the invoice shows paid and the client owes $0', () => {
  it('works as the checklist says', async () => {
    const c = await client('Full Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    const r = await pay({ clientId: c.id, amount: 1000, invoiceIds: [inv.id], reference: 'ZL-1' })
    expect(r.status).toBe(201)
    const saved = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.id } })
    expect(saved).toMatchObject({ status: 'PAID', paymentMethod: 'ZELLE', paymentTransactionId: 'ZL-1' })
    expect(saved.datePaid?.toISOString().slice(0, 10)).toBe('2026-11-12')
    expect((await owes()).byClient['Full Co']).toBeUndefined()
  })
})

describe('short payment: choose "short paid"; the invoice shows what is still owed and the client is on the owes list', () => {
  it('works as the checklist says', async () => {
    const c = await client('Short Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')

    // Less than the invoice with no choice made: the app asks which it is.
    const ask = await pay({ clientId: c.id, amount: 600, invoiceIds: [inv.id] })
    expect(ask.status).toBe(400)
    expect(ask.body.code).toBe('CHOOSE_SHORT_OR_FEE')
    expect(await prisma.clientPayment.count()).toBe(0)

    const r = await pay({ clientId: c.id, amount: 600, invoiceIds: [inv.id], shortfall: 'short' })
    expect(r.status).toBe(201)
    expect(r.body.stillOwed).toBe(400)
    expect(await statusOf(inv.id)).toBe('SENT')
    const list = await owes()
    expect(list.byClient['Short Co']).toBe(400)
    expect(list.clients[0].invoices[0]).toMatchObject({ invoiceNumber: 'T-001', total: 1000, paid: 600, owed: 400 })
  })
})

describe('payment with a fee taken: choose "paid in full, the difference was a fee"', () => {
  it('the invoice is paid, the client is not on the owes list, and the fee is noted', async () => {
    const c = await client('QuickBooks Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    const r = await pay({ clientId: c.id, amount: 970, method: 'QUICKBOOKS', invoiceIds: [inv.id], shortfall: 'fee' })
    expect(r.status).toBe(201)
    expect(r.body).toMatchObject({ fee: 30, stillOwed: 0 })
    expect(await statusOf(inv.id)).toBe('PAID')
    expect((await owes()).byClient['QuickBooks Co']).toBeUndefined()
    const payment = await prisma.clientPayment.findFirstOrThrow({ include: { applications: true } })
    expect(payment).toMatchObject({ amount: 970, fee: 30, method: 'QUICKBOOKS' })
    expect(payment.applications).toMatchObject([{ amount: 970, fee: 30 }])
  })
})

describe('one payment covering two invoices: both are marked paid correctly', () => {
  it('it stays one $3,000 payment, showing how much went to each', async () => {
    const c = await client('Two Invoice Co')
    const older = await invoice(c.id, 1200, '2026-11-05')
    const newer = await invoice(c.id, 1800, '2026-11-20')
    const r = await pay({ clientId: c.id, amount: 3000, method: 'CHECK', reference: '1042', invoiceIds: [newer.id, older.id] })
    expect(r.status).toBe(201)
    expect(await statusOf(older.id)).toBe('PAID')
    expect(await statusOf(newer.id)).toBe('PAID')
    const payments = await prisma.clientPayment.findMany({ include: { applications: true } })
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({ amount: 3000, reference: '1042', method: 'CHECK' })
    const applied = Object.fromEntries(payments[0].applications.map(a => [a.invoiceId, a.amount]))
    expect(applied).toEqual({ [older.id]: 1200, [newer.id]: 1800 })
  })
})

describe('two payments for one invoice: it is paid once both are recorded', () => {
  it('works as the checklist says', async () => {
    const c = await client('Two Payment Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    await pay({ clientId: c.id, amount: 400, invoiceIds: [inv.id], shortfall: 'short' })
    expect(await statusOf(inv.id)).toBe('SENT')
    expect((await owes()).byClient['Two Payment Co']).toBe(600)
    const second = await pay({ clientId: c.id, amount: 600, receivedOn: '2026-11-13', invoiceIds: [inv.id] })
    expect(second.status).toBe(201)
    expect(await statusOf(inv.id)).toBe('PAID')
    expect(await prisma.clientPayment.count()).toBe(2)
    expect((await owes()).byClient['Two Payment Co']).toBeUndefined()
  })
})

describe('"who owes us" list: the amounts match each client\'s unpaid invoices', () => {
  it('sent invoices only, less what has been paid; drafts and paid invoices are not on it', async () => {
    const a = await client('Acme')
    const b = await client('Bigco')
    const p = await client('Paid Up Co')
    const a1 = await invoice(a.id, 1000, '2026-11-05')
    await invoice(a.id, 500, '2026-11-20')
    await invoice(a.id, 999, '2026-11-25', 'DRAFT')
    await invoice(b.id, 2000, '2026-11-12')
    const p1 = await invoice(p.id, 750, '2026-11-08')
    await pay({ clientId: a.id, amount: 400, invoiceIds: [a1.id], shortfall: 'short' })
    await pay({ clientId: p.id, amount: 750, invoiceIds: [p1.id] })

    const list = await owes()
    expect(list.byClient).toEqual({ Bigco: 2000, Acme: 1100 })
    expect(list.total).toBe(3100)
    // The same figure as adding up each client's sent invoices by hand.
    for (const c of list.clients) {
      const sent = await prisma.invoice.findMany({ where: { clientId: c.clientId, status: 'SENT' }, include: { paymentApplications: true } })
      const byHand = sent.reduce((s, i) => s + i.totalAmount - i.paymentApplications.reduce((x, y) => x + y.amount + y.fee, 0), 0)
      expect(c.owed).toBe(Math.round(byHand * 100) / 100)
    }
  })

  it("the client page's Billing card says the same as the list (Josh, Dec 9: what is still owed, everywhere)", async () => {
    const a = await client('Acme')
    const a1 = await invoice(a.id, 1000, '2026-11-05')
    await pay({ clientId: a.id, amount: 600, invoiceIds: [a1.id], shortfall: 'short' })
    const body = await (await clientRoute(new Request('http://test'), { params: { id: a.id } })).json()
    const profile = body.client ?? body
    expect(billingStatus('recurring', profile.invoices, 'EMAIL').value).toBe('$400 due')
    expect((await owes()).byClient.Acme).toBe(400)
  })
})

describe('keeping the records honest', () => {
  it('more than is owed is refused, and nothing is recorded', async () => {
    const c = await client('Over Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    const r = await pay({ clientId: c.id, amount: 1100, invoiceIds: [inv.id] })
    expect(r.status).toBe(400)
    expect(r.body.error).toMatch(/\$100\.00 more than this invoice owes/)
    expect(await prisma.clientPayment.count()).toBe(0)
  })

  it("a draft, a paid invoice and another client's invoice can't take a payment", async () => {
    const c = await client('Guard Co')
    const other = await client('Other Co')
    const draft = await invoice(c.id, 500, '2026-11-10', 'DRAFT')
    const paid = await invoice(c.id, 500, '2026-11-10', 'PAID')
    const theirs = await invoice(other.id, 500, '2026-11-10')
    expect((await pay({ clientId: c.id, amount: 500, invoiceIds: [draft.id] })).status).toBe(409)
    expect((await pay({ clientId: c.id, amount: 500, invoiceIds: [paid.id] })).status).toBe(409)
    expect((await pay({ clientId: c.id, amount: 500, invoiceIds: [theirs.id] })).status).toBe(400)
    expect(await prisma.clientPayment.count()).toBe(0)
  })

  it('removing a payment recorded by mistake puts its invoices back to owing', async () => {
    const c = await client('Mistake Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    const r = await pay({ clientId: c.id, amount: 1000, invoiceIds: [inv.id] })
    const res = await removeRoute(new Request('http://test', { method: 'DELETE' }), { params: { id: r.body.paymentId } })
    expect(res.status).toBe(200)
    const saved = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.id } })
    expect(saved).toMatchObject({ status: 'SENT', datePaid: null, paymentMethod: null })
    expect((await owes()).byClient['Mistake Co']).toBe(1000)
  })

  it('the one-click "mark paid" records a payment for what was still owed, and its undo removes it', async () => {
    const c = await client('One Click Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    await pay({ clientId: c.id, amount: 300, invoiceIds: [inv.id], shortfall: 'short' })
    const res = await markPaid(post({ paymentMethod: 'ZELLE' }), { params: { id: inv.id } })
    expect(res.status).toBe(200)
    const payments = await (await listRoute(new Request(`http://test/api/client-payments?clientId=${c.id}`))).json()
    expect(payments.payments.map((p: { amount: number; source: string }) => [p.amount, p.source]).sort()).toEqual([[300, 'RECORDED'], [700, 'MARK_PAID']])

    const undo = await undoMarkPaid(new Request('http://test', { method: 'DELETE' }), { params: { id: inv.id } })
    expect(undo.status).toBe(200)
    expect(await statusOf(inv.id)).toBe('SENT')
    expect((await owes()).byClient['One Click Co']).toBe(700) // the recorded $300 stays
  })

  it('an invoice paid by a recorded payment is not undone by the one-click undo: remove the payment instead', async () => {
    const c = await client('Recorded Co')
    const inv = await invoice(c.id, 1000, '2026-11-10')
    await pay({ clientId: c.id, amount: 1000, invoiceIds: [inv.id] })
    const undo = await undoMarkPaid(new Request('http://test', { method: 'DELETE' }), { params: { id: inv.id } })
    expect(undo.status).toBe(409)
    expect(await statusOf(inv.id)).toBe('PAID')
    expect(await prisma.clientPayment.count()).toBe(1)
  })
})
