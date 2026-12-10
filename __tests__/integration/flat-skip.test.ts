/**
 * Week 3 item 3, Josh's rule for a skipped clean on a flat account: nothing
 * automatic. They choose a credit for the client (an amount or none) and what
 * comes off the cleaner's month (an amount or none), and the invoice, the pay
 * screens and the Dashboard all show the same.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { ensureOperationalDataForDateRange } from '@/lib/operational-reconciliation'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { GET as clientOverview } from '@/app/api/dashboard/client-overview/route'

const PERIOD = '2026-09'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-30T15:00:00.000Z'))
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

/** $3,000 a month to the client, $2,200 to the cleaner, five Tuesdays. */
async function seed() {
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Flat Cleaner' } })
  const client = await prisma.client.create({
    data: { name: 'Flat Gym', billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE', invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Gym', address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(1).getUTCDay()]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 3000, defaultSubcontractorRate: 2200,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: day(1),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })
  const visit = await prisma.job.findFirstOrThrow({ where: { scheduleId: schedule.id, date: day(15) } })
  return { cleaner, client, visit }
}

const skip = async (id: string, body: object) => {
  const res = await putJob(new Request(`http://test/api/jobs/${id}`, {
    method: 'PUT', body: JSON.stringify({ status: 'CANCELLED', notes: 'Skipped: client closed', ...body }),
  }), { params: { id } })
  expect(res.status).toBe(200)
}

async function invoice(clientId: string) {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  const rows = ((await res.json()).candidates as Array<{ clientId: string; total: number; lineItems: Array<{ price: number; description: string }> }>)
    .filter(c => c.clientId === clientId)
  expect(rows).toHaveLength(1)
  return rows[0]
}

async function toDo(cleanerId: string) {
  const res = await getPayables(new Request(`http://test/api/payables/data?period=${PERIOD}`))
  return ((await res.json()).cleaners.find((c: { id: string }) => c.id === cleanerId)?.total ?? 0) as number
}

async function dashboard() {
  const res = await clientOverview(new Request('http://test/dash?year=2026&month=8') as never)
  const row = (await res.json()).clients.find((c: { name: string } | null) => c?.name === 'Flat Gym')
  return { revenue: row?.periodRevenue as number, cost: row?.periodCleanerCost as number }
}

describe('a skipped clean on a flat account', () => {
  it('credits the client and cuts the cleaner by the amounts chosen', async () => {
    const { cleaner, client, visit } = await seed()
    await skip(visit.id, { clientCredit: 150, usualCleanerCut: 100 })

    const inv = await invoice(client.id)
    expect(inv.total).toBe(2850)
    expect(inv.lineItems.some(li => li.price === -150 && /skipped/i.test(li.description))).toBe(true)
    expect(await toDo(cleaner.id)).toBe(2100)
    expect(await dashboard()).toEqual({ revenue: 2850, cost: 2100 })
  })

  it('changes nothing when they choose no credit and the full month', async () => {
    const { cleaner, client, visit } = await seed()
    await skip(visit.id, {})

    expect((await invoice(client.id)).total).toBe(3000)
    expect(await toDo(cleaner.id)).toBe(2200)
    expect(await dashboard()).toEqual({ revenue: 3000, cost: 2200 })
  })

  it('drops the credit and the cut when the clean is put back', async () => {
    const { cleaner, client, visit } = await seed()
    await skip(visit.id, { clientCredit: 150, usualCleanerCut: 100 })
    const res = await putJob(new Request(`http://test/api/jobs/${visit.id}`, { method: 'PUT', body: JSON.stringify({ status: 'SCHEDULED' }) }), { params: { id: visit.id } })
    expect(res.status).toBe(200)

    expect((await invoice(client.id)).total).toBe(3000)
    expect(await toDo(cleaner.id)).toBe(2200)
    expect(await dashboard()).toEqual({ revenue: 3000, cost: 2200 })
  })
})
