/**
 * Week 3 item 3 on a per-clean account (Josh's checklist, section 2): a skip
 * drops off the invoice, a cancellation fee shows on it, and a substitute is
 * owed that clean's rate while the usual cleaner isn't. Invoice, To-do and
 * the Dashboard agree.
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

/** $100 a clean to the client, $60 to the cleaner, five Tuesdays. */
async function seed() {
  const usual = await prisma.subcontractor.create({ data: { name: 'Usual' } })
  const sub = await prisma.subcontractor.create({ data: { name: 'Substitute' } })
  const client = await prisma.client.create({
    data: { name: 'Per Clean Shop', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Shop', address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: usual.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(1).getUTCDay()]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 100, defaultSubcontractorRate: 60,
      clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: day(1),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })
  const visit = await prisma.job.findFirstOrThrow({ where: { scheduleId: schedule.id, date: day(15) } })
  return { usual, sub, client, visit }
}

const edit = async (id: string, body: object) => {
  const res = await putJob(new Request(`http://test/api/jobs/${id}`, { method: 'PUT', body: JSON.stringify(body) }), { params: { id } })
  expect(res.status).toBe(200)
}

async function invoice(clientId: string) {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  const rows = ((await res.json()).candidates as Array<{ clientId: string; total: number; lineItems: Array<{ price: number; sourceType: string }> }>)
    .filter(c => c.clientId === clientId)
  expect(rows).toHaveLength(1)
  return rows[0]
}

async function toDo(cleanerId: string) {
  const res = await getPayables(new Request('http://test/api/payables/data?period=2026-09'))
  return ((await res.json()).cleaners.find((c: { id: string }) => c.id === cleanerId)?.total ?? 0) as number
}

async function dashboard() {
  const res = await clientOverview(new Request('http://test/dash?year=2026&month=8') as never)
  const row = (await res.json()).clients.find((c: { name: string } | null) => c?.name === 'Per Clean Shop')
  return { revenue: row?.periodRevenue as number, cost: row?.periodCleanerCost as number }
}

describe('one clean changed on a per-clean account', () => {
  it('a skip with no charge and no pay drops off the invoice and the pay', async () => {
    const { usual, client, visit } = await seed()
    await edit(visit.id, { status: 'CANCELLED', clientRate: 0, subcontractorRate: 0, notes: 'Skipped' })

    expect((await invoice(client.id)).total).toBe(400)
    expect(await toDo(usual.id)).toBe(240)
    expect(await dashboard()).toEqual({ revenue: 400, cost: 240 })
  })

  it('a cancellation fee is billed and passed to the cleaner', async () => {
    const { usual, client, visit } = await seed()
    await edit(visit.id, { status: 'CANCELLED', cancellationFee: 50, notes: 'Cancelled late' })

    const inv = await invoice(client.id)
    expect(inv.total).toBe(450)
    expect(inv.lineItems.filter(li => li.sourceType === 'CANCELLATION_FEE').map(li => li.price)).toEqual([50])
    expect(await toDo(usual.id)).toBe(290)
    expect(await dashboard()).toEqual({ revenue: 450, cost: 290 })
  })

  it('a substitute is owed that clean and the usual cleaner is not', async () => {
    const { usual, sub, client, visit } = await seed()
    await edit(visit.id, { subcontractorId: sub.id, subcontractorRate: 70 })

    expect((await invoice(client.id)).total).toBe(500)
    expect(await toDo(sub.id)).toBe(70)
    expect(await toDo(usual.id)).toBe(240)
    expect(await dashboard()).toEqual({ revenue: 500, cost: 310 })
  })
})
