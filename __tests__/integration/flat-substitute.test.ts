/**
 * Week 3 item 3, Josh's rule for a substitute on a flat-paid account: the
 * substitute gets the custom rate set for that clean; the usual cleaner's
 * month is reduced by the share of cleans they missed, and that cut can be
 * overridden. Both cleaners can be paid, and every screen agrees (CF-11: the
 * substitute was owed a full month and only one of the two could be paid).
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
import { GET as getCleaners } from '@/app/api/cleaners/data/route'
import { GET as getProfile } from '@/app/api/cleaners/[id]/profile/route'
import { POST as postPayment } from '@/app/api/subcontractors/[id]/payments/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { GET as clientOverview } from '@/app/api/dashboard/client-overview/route'

const PERIOD = '2026-09'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))
const ymd = (d: Date) => d.toISOString().slice(0, 10)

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

/** A flat month: $2,200 to the cleaner for five Tuesdays (Sep 1, 8, 15, 22, 29). */
async function seed() {
  const usual = await prisma.subcontractor.create({ data: { name: 'Usual Cleaner' } })
  const sub = await prisma.subcontractor.create({ data: { name: 'Substitute' } })
  const client = await prisma.client.create({
    data: { name: 'Flat Office', billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE', startDate: day(1) },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Office', address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: usual.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(1).getUTCDay()]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 3000, defaultSubcontractorRate: 2200,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: day(1),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })
  const visits = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { lte: day(30) } }, orderBy: { date: 'asc' } })
  expect(visits.map(v => ymd(v.date))).toEqual(['2026-09-01', '2026-09-08', '2026-09-15', '2026-09-22', '2026-09-29'])
  return { usual, sub, client, visits }
}

const editVisit = async (id: string, body: object) => {
  const res = await putJob(new Request(`http://test/api/jobs/${id}`, { method: 'PUT', body: JSON.stringify(body) }), { params: { id } })
  expect(res.status).toBe(200)
}

async function payables() {
  const res = await getPayables(new Request(`http://test/api/payables/data?period=${PERIOD}`))
  expect(res.status).toBe(200)
  return (await res.json()).cleaners as Array<{ id: string; total: number; accounts: Array<{ itemKind?: string; payableItemIds: string[] }> }>
}
const toDo = async (cleanerId: string) => (await payables()).find(c => c.id === cleanerId)?.total ?? 0

async function cleanersPage(cleanerId: string) {
  const res = await getCleaners(new Request(`http://test/api/cleaners/data?period=${PERIOD}`))
  const row = (await res.json()).cleaners.find((c: { id: string }) => c.id === cleanerId)
  return (row?.accounts ?? []).reduce((s: number, a: { owed: number }) => s + a.owed, 0)
}

async function profile(cleanerId: string) {
  const res = await getProfile(new Request(`http://test/api/cleaners/${cleanerId}/profile?period=${PERIOD}`), { params: { id: cleanerId } })
  return (await res.json()).owedNow as number
}

async function dashboardCleanerCost() {
  const res = await clientOverview(new Request('http://test/dash?year=2026&month=8') as never)
  const row = (await res.json()).clients.find((c: { name: string } | null) => c?.name === 'Flat Office')
  return row?.periodCleanerCost as number
}

/** Pay a cleaner everything To-do lists, as its Mark paid bar does. */
async function payAll(cleanerId: string) {
  const accounts = (await payables()).find(c => c.id === cleanerId)?.accounts ?? []
  const body = {
    jobIds: [...new Set(accounts.filter(a => a.itemKind !== 'addon').flatMap(a => a.payableItemIds))],
    addOnIds: [...new Set(accounts.filter(a => a.itemKind === 'addon').flatMap(a => a.payableItemIds))],
    datePaid: '2026-09-30', notes: 'Method: Zelle', confirmNoInvoice: true,
  }
  const res = await postPayment(new Request('http://test/pay', { method: 'POST', body: JSON.stringify(body) }), { params: { id: cleanerId } })
  expect(res.status).toBe(201)
  return (await prisma.subcontractorPayment.findMany({ where: { subcontractorId: cleanerId } })).reduce((s, p) => s + p.totalAmount, 0)
}

describe('a substitute covers one clean on a flat-paid account', () => {
  it('pays the substitute their rate and cuts the usual cleaner by one clean of five', async () => {
    const { usual, sub, visits } = await seed()
    await editVisit(visits[2].id, { subcontractorId: sub.id, subcontractorRate: 125 })

    for (const screen of [toDo, cleanersPage, profile]) {
      expect(await screen(sub.id)).toBe(125)
      expect(await screen(usual.id)).toBe(1760) // 2,200 - 2,200 / 5
    }
    expect(await dashboardCleanerCost()).toBe(1885)

    expect(await payAll(usual.id)).toBe(1760)
    expect(await payAll(sub.id)).toBe(125)
    expect(await toDo(usual.id)).toBe(0)
    expect(await toDo(sub.id)).toBe(0)
  })

  it('takes a custom amount off the usual cleaner instead, when one is set', async () => {
    const { usual, sub, visits } = await seed()
    await editVisit(visits[2].id, { subcontractorId: sub.id, subcontractorRate: 125, usualCleanerCut: 200 })

    expect(await toDo(usual.id)).toBe(2000)
    expect(await profile(usual.id)).toBe(2000)
    expect(await dashboardCleanerCost()).toBe(2125)
  })

  it('puts the usual pay back when the usual cleaner is set on the clean again', async () => {
    const { usual, sub, visits } = await seed()
    await editVisit(visits[2].id, { subcontractorId: sub.id, subcontractorRate: 125 })
    await editVisit(visits[2].id, { subcontractorId: usual.id })

    expect((await prisma.job.findUniqueOrThrow({ where: { id: visits[2].id } })).subcontractorRate).toBe(2200)
    expect(await toDo(usual.id)).toBe(2200)
    expect(await toDo(sub.id)).toBe(0)
    expect(await dashboardCleanerCost()).toBe(2200)
  })
})
