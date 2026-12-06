/**
 * Audit, Dec 5, finding 1: a flat-rate client never counted as paid.
 *
 * A flat invoice's monthly line is linked to no visit, and the pay screens
 * looked for paid invoices only through lines linked to visits. So Josh's
 * over-$2,600 hold never lifted for his biggest accounts (Dordick DTLA $4,500
 * to Maggie, Everybody Gym $4,300 to Celeste), "Client paid us?" read 0 of N,
 * and a cleaner paid "after the client pays" never became payable.
 *
 * Finding 2: the Dashboard, To-do and calendar data were cached by the
 * browser for up to a minute, so an edit showed on one screen and not another.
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
import { GET as dashboardGET } from '@/app/api/dashboard/client-overview/route'
import { GET as operationsGET } from '@/app/api/dashboard/operations/route'
import { GET as visitsGET } from '@/app/api/jobs/by-date-range/route'
import { GET as calendarGET } from '@/app/api/calendar/data/route'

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

/** A flat-rate client whose cleaner is paid $3,000 a month, over the $2,600 line. */
async function seed(cadence = 'IMMEDIATE') {
  const client = await prisma.client.create({
    data: { name: 'Big Flat Co', billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE', invoicingEmail: 'billing@example.test', startDate: noon('2026-11-02') },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Big Flat Co', address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Flat Cleaner', paymentCadence: cadence } })
  await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([1, 2, 3, 4, 5]),
      timeType: 'SPECIFIC', startTime: '19:00', defaultClientRate: 5000, defaultSubcontractorRate: 3000,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: noon('2026-11-02'), cadenceAnchor: noon('2026-11-02'),
    },
  })
  return { clientId: client.id, cleanerId: cleaner.id }
}

/** November's invoice, made and sent the way the invoice review does it. */
async function invoiceNovember(clientId: string): Promise<string> {
  const res = await candidatesGET(new Request('http://test/c?start=2026-11-01&end=2026-11-30') as never)
  const row = (await res.json()).candidates.find((c: { clientId: string }) => c.clientId === clientId)
  const created = await createInvoicePOST(new Request('http://test/api/invoices', {
    method: 'POST',
    body: JSON.stringify({
      clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: '2026-11', previewOnly: true, showPaymentOptions: true,
      lineItems: row.lineItems.map((li: { description: string; quantity: number; price: number }) => ({ description: li.description, amount: li.quantity * li.price, jobId: null, addOnServiceId: null })),
    }),
  }))
  expect(created.status).toBe(200)
  const { id } = await created.json()
  expect((await finalizePOST(new Request('http://test', { method: 'POST' }), { params: Promise.resolve({ id }) })).status).toBe(200)
  expect((await markSentPOST(new Request('http://test', { method: 'POST', body: '{}' }), { params: { id } } as never)).status).toBe(200)
  return id
}

async function todoAccount(cleanerId: string, clientId: string) {
  const body = await (await payablesGET(new Request('http://test/p?period=2026-11'))).json()
  const cleaner = body.cleaners.find((c: { id: string }) => c.id === cleanerId)
  return cleaner?.accounts.find((a: { id: string }) => a.id.startsWith(`${clientId}:`))
}
async function cleanersRow(cleanerId: string) {
  const body = await (await cleanersGET(new Request('http://test/c?period=2026-11'))).json()
  return body.cleaners.find((c: { id: string }) => c.id === cleanerId)
}
const pay = (clientId: string, invoiceId: string) => recordPayment(new Request('http://test', {
  method: 'POST',
  body: JSON.stringify({ clientId, amount: 5000, invoiceIds: [invoiceId], receivedOn: '2026-11-20', method: 'ZELLE' }),
}))

describe('a flat-rate client that has paid counts as paid', () => {
  it('lifts the over-$2,600 hold on To-do once the flat invoice is paid', async () => {
    const { clientId, cleanerId } = await seed()
    const invoiceId = await invoiceNovember(clientId)

    const before = await todoAccount(cleanerId, clientId)
    expect(before.owed).toBe(3000)
    expect(before.reason).toMatch(/waiting on the client to pay/)
    expect(before.clientInvoiceIds).toEqual([invoiceId]) // "Mark client paid" can find it

    expect((await pay(clientId, invoiceId)).status).toBe(201)
    const after = await todoAccount(cleanerId, clientId)
    expect(after.reason).not.toMatch(/waiting on the client to pay/)
    expect(after.status).not.toBe('waiting')
  })

  it('shows the client as paid on the Cleaners page', async () => {
    const { clientId, cleanerId } = await seed()
    const invoiceId = await invoiceNovember(clientId)
    expect((await cleanersRow(cleanerId)).clientPaidTally).toEqual({ paid: 0, total: 1 })

    await pay(clientId, invoiceId)
    const row = await cleanersRow(cleanerId)
    expect(row.clientPaidTally).toEqual({ paid: 1, total: 1 })
    expect(row.accounts[0].clientHasPaid).toBe(true)
  })

  it('makes a cleaner paid "after the client pays" payable once the client pays', async () => {
    const { clientId, cleanerId } = await seed('AFTER_CLIENT_PAYS')
    const invoiceId = await invoiceNovember(clientId)
    expect((await todoAccount(cleanerId, clientId)).status).toBe('waiting')

    await pay(clientId, invoiceId)
    expect((await todoAccount(cleanerId, clientId)).status).toBe('safe')
  })

  it('a sent but unpaid flat invoice is not paid, and a voided one does not count', async () => {
    const { clientId, cleanerId } = await seed()
    const invoiceId = await invoiceNovember(clientId)
    expect((await cleanersRow(cleanerId)).clientPaidTally.paid).toBe(0)
    await prisma.invoice.update({ where: { id: invoiceId }, data: { status: 'VOID' } })
    expect((await todoAccount(cleanerId, clientId)).clientInvoiceIds).toEqual([])
  })
})

describe('screens are never answered from the browser cache', () => {
  it('the Dashboard, its special cleans, To-do and the calendar data say no-store', async () => {
    await seed()
    const responses = [
      await dashboardGET(new Request('http://test/d?year=2026&month=10') as never),
      await operationsGET(new Request('http://test/o?year=2026&month=10') as never),
      await payablesGET(new Request('http://test/p?period=2026-11')),
      await visitsGET(new Request('http://test/v?start=2026-11-01&end=2026-11-30')),
      await calendarGET(),
    ]
    for (const res of responses) expect(res.headers.get('cache-control')).toBe('private, no-store')
  })
})
