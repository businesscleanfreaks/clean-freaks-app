/**
 * One rule for "has the client paid for this visit" (lib/visit-billing.ts).
 *
 * A preview is saved as a VOID invoice whose lines stay on the visits. To-do
 * and the Cleaners page counted those lines, so an invoice previewed and
 * then left kept a cleaner's over-$2,600 payout on hold after the client
 * paid the real invoice (review, Dec 8).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { POST as createInvoicePOST } from '@/app/api/invoices/route'
import { POST as finalizePOST } from '@/app/api/invoices/[id]/finalize/route'
import { POST as markSentPOST } from '@/app/api/invoices/[id]/mark-sent/route'
import { POST as recordPayment } from '@/app/api/client-payments/route'
import { GET as payablesGET } from '@/app/api/payables/data/route'
import { GET as cleanersGET } from '@/app/api/cleaners/data/route'
import { billingFrom } from '@/lib/visit-billing'

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-20T20:00:00.000Z')) // Fri Nov 20, noon in Los Angeles
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

/** A per-clean client whose one November clean pays the cleaner $3,000, over the $2,600 line. */
async function seed() {
  const client = await prisma.client.create({
    data: { name: 'Big Clean Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', invoicingEmail: 'billing@example.test', startDate: noon('2026-11-02') },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Big Clean Co', address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Big Cleaner', paymentCadence: 'IMMEDIATE' } })
  await prisma.job.create({
    data: { locationId: location.id, subcontractorId: cleaner.id, date: noon('2026-11-10'), status: 'COMPLETED', clientRate: 5000, subcontractorRate: 3000 },
  })
  return { clientId: client.id, cleanerId: cleaner.id }
}

/** A preview of November's invoice, as the invoice review makes one. Returns its id. */
async function preview(clientId: string): Promise<string> {
  const res = await candidatesGET(new Request('http://test/c?start=2026-11-01&end=2026-11-30') as never)
  const row = (await res.json()).candidates.find((c: { clientId: string }) => c.clientId === clientId)
  const created = await createInvoicePOST(new Request('http://test/api/invoices', {
    method: 'POST',
    body: JSON.stringify({
      clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: '2026-11', previewOnly: true, showPaymentOptions: true,
      lineItems: row.lineItems.map((li: { description: string; quantity: number; price: number; jobId?: string }) => ({
        description: li.description, amount: li.quantity * li.price, jobId: li.jobId ?? null, addOnServiceId: null,
      })),
    }),
  }))
  expect(created.status).toBe(200)
  return (await created.json()).id
}

async function sendAndPay(clientId: string, invoiceId: string) {
  expect((await finalizePOST(new Request('http://test', { method: 'POST' }), { params: Promise.resolve({ id: invoiceId }) })).status).toBe(200)
  expect((await markSentPOST(new Request('http://test', { method: 'POST', body: '{}' }), { params: { id: invoiceId } } as never)).status).toBe(200)
  const paid = await recordPayment(new Request('http://test', {
    method: 'POST',
    body: JSON.stringify({ clientId, amount: 5000, invoiceIds: [invoiceId], receivedOn: '2026-11-20', method: 'ZELLE' }),
  }))
  expect(paid.status).toBe(201)
}

describe('an invoice previewed and left does not hold the cleaner', () => {
  it('the hold lifts and the Cleaners page counts the client as paid once the real invoice is paid', async () => {
    const { clientId, cleanerId } = await seed()
    const abandoned = await preview(clientId)
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: abandoned } })).status).toBe('VOID')
    await sendAndPay(clientId, await preview(clientId))

    const todo = (await (await payablesGET(new Request('http://test/p?period=2026-11'))).json())
      .cleaners.find((c: { id: string }) => c.id === cleanerId).accounts[0]
    expect(todo.reason).not.toMatch(/waiting on the client to pay/)
    expect(todo.status).not.toBe('waiting')

    const row = (await (await cleanersGET(new Request('http://test/c?period=2026-11'))).json())
      .cleaners.find((c: { id: string }) => c.id === cleanerId)
    expect(row.clientPaidTally).toEqual({ paid: 1, total: 1 })
  })
})

describe('the rule itself', () => {
  const billing = billingFrom(new Map([
    ['paid', new Map([['inv-1', 'PAID']])],
    ['part', new Map([['inv-2', 'SENT']])],
    ['twice', new Map([['inv-1', 'PAID'], ['inv-3', 'OVERDUE']])],
  ]))
  it('paid only when billed and every invoice billing it is PAID', () => {
    expect(billing.clientPaid(['paid'])).toBe(true)
    expect(billing.clientPaid(['part'])).toBe(false)
    expect(billing.clientPaid(['twice'])).toBe(false)
    expect(billing.clientPaid(['never-invoiced'])).toBe(false)
    expect(billing.clientPaid(['paid', 'never-invoiced'])).toBe(true) // a later visit not yet invoiced doesn't undo the paid month
  })
  it('"Mark client paid" offers only the sent invoices still owed', () => {
    expect(billing.openInvoiceIds(['paid', 'part', 'twice']).sort()).toEqual(['inv-2', 'inv-3'])
  })
})
