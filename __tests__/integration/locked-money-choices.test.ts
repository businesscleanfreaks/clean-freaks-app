/**
 * Week 3 item 11: a clear refusal before anything already invoiced or paid
 * changes. The skip credit and "taken off the usual cleaner's month" (week 3
 * item 3) change what a flat month bills and pays, so they follow the same
 * rule as a visit's price: not once the month's invoice is sent, or once the
 * cleaner's month is paid.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { ensureOperationalDataForDateRange } from '@/lib/operational-reconciliation'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { POST as createInvoicePOST } from '@/app/api/invoices/route'
import { POST as finalizePOST } from '@/app/api/invoices/[id]/finalize/route'
import { POST as markSentPOST } from '@/app/api/invoices/[id]/mark-sent/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { POST as postPayment } from '@/app/api/subcontractors/[id]/payments/route'

const PERIOD = '2026-09'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-30T20:00:00.000Z'))
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function seed() {
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Cleaner' } })
  const client = await prisma.client.create({
    data: { name: 'Flat Co', billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE', invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Main', address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(1).getUTCDay()]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 3000, defaultSubcontractorRate: 2200,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: day(1),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })
  const visits = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { lte: day(30) } }, orderBy: { date: 'asc' } })
  return { cleaner, client, visits }
}

const put = async (id: string, body: Record<string, unknown>) =>
  putJob(new Request(`http://test/api/jobs/${id}`, { method: 'PUT', body: JSON.stringify(body) }), { params: { id } })

async function sendMonthInvoice(clientId: string) {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  const row = (await res.json()).candidates.find((c: { clientId: string; status: string }) => c.clientId === clientId && c.status !== 'DRAFT_EXISTS')
  const created = await createInvoicePOST(new Request('http://test/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: PERIOD, previewOnly: true,
      lineItems: row.lineItems.map((li: { description: string; quantity: number; price: number; jobId?: string }) => ({
        description: li.description, amount: li.quantity * li.price, jobId: li.jobId || null, serviceDate: new Date().toISOString(),
      })),
    }),
  }))
  const { id } = await created.json()
  expect((await finalizePOST(new Request('http://test/finalize', { method: 'POST' }), { params: Promise.resolve({ id }) })).status).toBe(200)
  const sent = await markSentPOST(new Request('http://test/mark-sent', { method: 'POST', body: JSON.stringify({ confirmMismatch: true }) }), { params: { id } })
  expect(sent.status).toBe(200)
}

async function payMonth(cleanerId: string) {
  const res = await getPayables(new Request(`http://test/api/payables/data?period=${PERIOD}`))
  const accounts = ((await res.json()).cleaners.find((c: { id: string }) => c.id === cleanerId)?.accounts ?? []) as Array<{ itemKind?: string; payableItemIds: string[] }>
  const body = {
    jobIds: [...new Set(accounts.filter(a => a.itemKind !== 'addon').flatMap(a => a.payableItemIds))],
    addOnIds: [], datePaid: '2026-09-30', notes: 'Method: Zelle', confirmNoInvoice: true,
  }
  const paid = await postPayment(new Request('http://test/pay', { method: 'POST', body: JSON.stringify(body) }), { params: { id: cleanerId } })
  expect(paid.status).toBe(201)
}

describe('money choices on a month already invoiced or paid', () => {
  it('refuses a skip credit once the month\'s invoice is sent', async () => {
    const { client, visits } = await seed()
    expect((await put(visits[1].id, { status: 'CANCELLED' })).status).toBe(200)
    await sendMonthInvoice(client.id)

    const res = await put(visits[1].id, { clientCredit: 150 })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/sent or paid invoice/)
    expect((await prisma.job.findUnique({ where: { id: visits[1].id } }))!.clientCredit).toBeNull()
  })

  it('refuses taking money off the cleaner\'s month once it is paid', async () => {
    const { cleaner, visits } = await seed()
    expect((await put(visits[1].id, { status: 'CANCELLED' })).status).toBe(200)
    await payMonth(cleaner.id)

    const res = await put(visits[1].id, { usualCleanerCut: 200 })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/paid/)
    expect((await prisma.job.findUnique({ where: { id: visits[1].id } }))!.usualCleanerCut).toBeNull()
  })

  it('still allows both before invoicing and paying', async () => {
    const { visits } = await seed()
    expect((await put(visits[1].id, { status: 'CANCELLED' })).status).toBe(200)
    expect((await put(visits[1].id, { clientCredit: 150, usualCleanerCut: 200 })).status).toBe(200)
  })
})
