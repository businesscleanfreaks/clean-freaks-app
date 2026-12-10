/**
 * Week 3 item 2: paying a cleaner extra for one visit, with a reason, without
 * changing the client's price. The visit panel saves it as an add-on with a $0
 * client price; the cleaner is paid on top of the clean, the client is billed
 * nothing for it, and it is allowed after the client's invoice is out.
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
import { POST as addOnPOST } from '@/app/api/add-on-services/route'
import { DELETE as addOnDELETE } from '@/app/api/add-on-services/[id]/route'
import { GET as payablesGET } from '@/app/api/payables/data/route'

const TODAY = new Date('2026-09-24T15:00:00.000Z')
const PERIOD = '2026-09'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))
const TUESDAY = day(1).getUTCDay() // Sep 1, 8, 15, 22, 29

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
  await resetDb()
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

interface Candidate {
  candidateId: string
  clientId: string
  status: string
  total: number
  lineItems: Array<{ description: string; quantity: number; price: number; sourceType: string; sourceId?: string; jobId?: string }>
  jobIds: string[]
}

async function candidates(clientId: string): Promise<Candidate[]> {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  expect(res.status).toBe(200)
  return ((await res.json()) as { candidates: Candidate[] }).candidates.filter((c) => c.clientId === clientId)
}

async function seed() {
  const client = await prisma.client.create({
    data: { name: 'Extra Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Extra Cleaner' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Main', address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([TUESDAY]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 100, defaultSubcontractorRate: 60,
      clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: day(1),
    },
  })
  // Opening the month creates the visits.
  await candidates(client.id)
  const visit = await prisma.job.findFirstOrThrow({ where: { scheduleId: schedule.id, date: day(15) } })
  return { client, cleaner, visit }
}

const cleanerOwed = async (cleanerId: string) => {
  const res = await payablesGET(new Request(`http://test/api/payables/data?period=${PERIOD}`))
  expect(res.status).toBe(200)
  const body = await res.json()
  return body.cleaners.find((c: { id: string }) => c.id === cleanerId)?.total ?? 0
}

const payExtra = (jobId: string) =>
  addOnPOST(new Request('http://test/api/add-on-services', {
    method: 'POST',
    body: JSON.stringify({ jobId, description: 'First clean, extra time', clientRate: 0, subcontractorRate: 50 }),
  }))

async function invoiceMonth(clientId: string) {
  const [row] = await candidates(clientId)
  const res = await createInvoicePOST(new Request('http://test/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: PERIOD, previewOnly: true,
      lineItems: row.lineItems.map((li) => ({
        description: li.description, amount: li.quantity * li.price, jobId: li.jobId || null,
        addOnServiceId: li.sourceType === 'ADD_ON' ? li.sourceId || null : null, serviceDate: new Date().toISOString(),
      })),
    }),
  }))
  expect(res.status).toBe(200)
  const { id } = await res.json()
  expect((await finalizePOST(new Request('http://test/finalize', { method: 'POST' }), { params: Promise.resolve({ id }) })).status).toBe(200)
  return id as string
}

describe('paying a cleaner extra for one visit', () => {
  it('pays the cleaner on top and bills the client nothing for it', async () => {
    const { client, cleaner, visit } = await seed()
    const owedBefore = await cleanerOwed(cleaner.id)

    expect((await payExtra(visit.id)).status).toBe(200)

    expect((await cleanerOwed(cleaner.id)) - owedBefore).toBe(50)
    const [row] = await candidates(client.id)
    expect(row.total).toBe(500)
    expect(row.lineItems.some((li) => li.sourceType === 'ADD_ON')).toBe(false)
  })

  it('leaves an unsent invoice as it is', async () => {
    const { client, visit } = await seed()
    const invoiceId = await invoiceMonth(client.id)

    expect((await payExtra(visit.id)).status).toBe(200)

    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: true } })
    expect(invoice.totalAmount).toBe(500)
    expect(invoice.lineItems.some((li) => li.addOnServiceId)).toBe(false)
  })

  it('can be added, and undone, after the client invoice is sent', async () => {
    const { client, cleaner, visit } = await seed()
    const invoiceId = await invoiceMonth(client.id)
    await prisma.invoice.update({ where: { id: invoiceId }, data: { status: 'SENT' } })
    const owedBefore = await cleanerOwed(cleaner.id)

    const res = await payExtra(visit.id)
    expect(res.status).toBe(200)
    expect((await cleanerOwed(cleaner.id)) - owedBefore).toBe(50)
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).totalAmount).toBe(500)

    const { id } = await res.json()
    const undo = await addOnDELETE(new Request(`http://test/api/add-on-services/${id}`, { method: 'DELETE' }), { params: Promise.resolve({ id }) } as never)
    expect(undo.status).toBe(200)
    expect(await cleanerOwed(cleaner.id)).toBe(owedBefore)
  })

  it('is refused once the cleaner has been paid for that visit', async () => {
    const { visit } = await seed()
    await prisma.job.update({ where: { id: visit.id }, data: { subcontractorPaid: true } })

    const res = await payExtra(visit.id)
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/already paid/i)
    expect(await prisma.addOnService.count({ where: { jobId: visit.id } })).toBe(0)
  })
})
