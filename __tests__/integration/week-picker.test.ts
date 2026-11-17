import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('@/lib/cron-auth', () => ({ authorizeCron: () => true }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { POST as createSchedule } from '@/app/api/schedules/route'
import { PUT as putSchedule } from '@/app/api/schedules/[id]/route'
import { POST as previewRoute } from '@/app/api/schedules/preview/route'
import { POST as autoGenerate } from '@/app/api/jobs/auto-generate/route'
import { GET as byDateRange } from '@/app/api/jobs/by-date-range/route'
import { GET as dashboard } from '@/app/api/dashboard/client-overview/route'

/**
 * Week 2, item 3: which week an every-two-weeks client is on.
 * Checklist 1: CrossFit Montrose's regular and deeper cleans alternate, at
 * their own prices; every-two-weeks clients are on the right weeks.
 *
 * Today is Wednesday Nov 4, 2026, noon in Los Angeles.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const iso = (d: Date) => d.toISOString().slice(0, 10)
const body = (b: unknown, method = 'POST') => new Request('http://test', { method, body: JSON.stringify(b) })
const ctx = (id: string) => ({ params: { id } })

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-04T20:00:00.000Z'))
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

async function place(name: string) {
  const client = await prisma.client.create({ data: { name, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name, address: '1 Main St' } })
  return location
}

const tuesdays = (locationId: string, startDate: string, rate: number) => ({
  locationId, frequency: 'BI_WEEKLY', daysOfWeek: JSON.stringify([2]), timeType: 'SPECIFIC', startTime: '21:00',
  defaultClientRate: rate, defaultSubcontractorRate: rate / 2, clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN',
  startDate,
})

async function days(scheduleId: string) {
  return (await prisma.job.findMany({ where: { scheduleId, status: { not: 'CANCELLED' } }, orderBy: { date: 'asc' } })).map(j => iso(j.date))
}

describe('CrossFit Montrose: two services, alternating Tuesdays', () => {
  it('each on its own week, at its own price, never the same day, through the nightly fill', async () => {
    const loc = await place('CrossFit Montrose')
    const regular = await (await createSchedule(body(tuesdays(loc.id, '2026-11-10', 300)))).json()
    const deeper = await (await createSchedule(body(tuesdays(loc.id, '2026-11-17', 450)))).json()
    await autoGenerate(new Request('http://test', { method: 'POST' }))

    const r = await days(regular.id)
    const d = await days(deeper.id)
    expect(r.slice(0, 3)).toEqual(['2026-11-10', '2026-11-24', '2026-12-08'])
    expect(d.slice(0, 3)).toEqual(['2026-11-17', '2026-12-01', '2026-12-15'])
    expect(r.filter(x => d.includes(x))).toEqual([])
    // Every Tuesday from Nov 10 has exactly one of them.
    const all = [...r, ...d].sort()
    for (let i = 1; i < all.length; i++) {
      expect((noon(all[i]).getTime() - noon(all[i - 1]).getTime()) / 86_400_000).toBe(7)
    }
    const prices = await prisma.job.findMany({ where: { locationId: loc.id }, select: { scheduleId: true, clientRate: true } })
    expect(new Set(prices.filter(p => p.scheduleId === regular.id).map(p => p.clientRate))).toEqual(new Set([300]))
    expect(new Set(prices.filter(p => p.scheduleId === deeper.id).map(p => p.clientRate))).toEqual(new Set([450]))
  })
})

describe('fixing the week of a running every-two-weeks client', () => {
  it('moves the cleans from today to the other week, and leaves the past alone', async () => {
    const loc = await place('Wrong Week Co')
    // Set up in September on the same weeks as another service by mistake.
    const s = await prisma.schedule.create({
      data: { ...tuesdays(loc.id, '', 300), startDate: noon('2026-09-08'), cadenceAnchor: noon('2026-09-08') },
    })
    await prisma.job.create({ data: { locationId: loc.id, scheduleId: s.id, date: noon('2026-10-20'), clientRate: 300, subcontractorRate: 150, status: 'COMPLETED' } })
    await putSchedule(body({ startDate: '2026-09-08' }, 'PUT'), ctx(s.id)) // builds the future
    expect((await days(s.id)).filter(d => d >= '2026-11-04').slice(0, 2)).toEqual(['2026-11-17', '2026-12-01'])

    // The preview shows the new weeks before saving.
    const preview = await (await previewRoute(body({ scheduleId: s.id, updates: { cadenceAnchor: '2026-11-10' } }))).json()
    expect(preview.preview.firstJobDate).toBe('2026-11-10')

    const res = await putSchedule(body({ cadenceAnchor: '2026-11-10' }, 'PUT'), ctx(s.id))
    expect(res.status).toBe(200)
    const after = await days(s.id)
    expect(after.filter(d => d >= '2026-11-04').slice(0, 3)).toEqual(['2026-11-10', '2026-11-24', '2026-12-08'])
    expect(after).toContain('2026-10-20') // the past clean stays
  })
})

describe('fixing the week, then looking at the past', () => {
  it('the past stays exactly as it was: no cleans are filled in on the new weeks', async () => {
    // Nov 17 test round: four past cleans appeared on the new weeks for
    // Interior Doors Co. the moment October was opened after its week was
    // fixed, each about to be marked done, billed and paid.
    const loc = await place('Past Kept Co')
    const s = await prisma.schedule.create({
      data: { ...tuesdays(loc.id, '', 300), startDate: noon('2026-09-08'), cadenceAnchor: noon('2026-09-08') },
    })
    const past = ['2026-09-08', '2026-09-22', '2026-10-06', '2026-10-20', '2026-11-03']
    for (const d of past) {
      await prisma.job.create({ data: { locationId: loc.id, scheduleId: s.id, date: noon(d), clientRate: 300, subcontractorRate: 150, status: 'COMPLETED' } })
    }
    const octoberBefore = (await (await dashboard(new Request('http://test/d?year=2026&month=9') as never)).json()).clients
      .find((c: { name?: string } | null) => c?.name === 'Past Kept Co')?.periodRevenue

    expect((await putSchedule(body({ cadenceAnchor: '2026-11-10' }, 'PUT'), ctx(s.id))).status).toBe(200)
    // Open the calendar on September to November, and the Dashboard on October.
    await byDateRange(new Request('http://test/j?start=2026-09-01&end=2026-11-30'))
    const octoberAfter = (await (await dashboard(new Request('http://test/d?year=2026&month=9') as never)).json()).clients
      .find((c: { name?: string } | null) => c?.name === 'Past Kept Co')?.periodRevenue

    const after = await days(s.id)
    expect(after.filter(d => d < '2026-11-04')).toEqual(past)
    expect(after.filter(d => d >= '2026-11-04').slice(0, 3)).toEqual(['2026-11-10', '2026-11-24', '2026-12-08'])
    expect(octoberAfter).toBe(octoberBefore)
    expect(octoberAfter).toBe(600)
  })
})

describe('a schedule that has not started yet', () => {
  it('moved to the next week, its cleans follow the new first clean', async () => {
    const loc = await place('Not Yet Co')
    const s = await (await createSchedule(body(tuesdays(loc.id, '2026-11-10', 200)))).json()
    expect((await days(s.id)).slice(0, 2)).toEqual(['2026-11-10', '2026-11-24'])
    const res = await putSchedule(body({ startDate: '2026-11-17' }, 'PUT'), ctx(s.id))
    expect(res.status).toBe(200)
    // It used to keep counting from Nov 10, so the first clean became Nov 24.
    expect((await days(s.id)).slice(0, 2)).toEqual(['2026-11-17', '2026-12-01'])
  })

  it('a running schedule keeps its weeks when saved with its start date', async () => {
    const loc = await place('Running Co')
    const s = await prisma.schedule.create({
      data: { ...tuesdays(loc.id, '', 200), startDate: noon('2026-09-08'), cadenceAnchor: noon('2026-09-08') },
    })
    await putSchedule(body({ startDate: '2026-09-08', defaultClientRate: 210 }, 'PUT'), ctx(s.id))
    expect((await days(s.id)).slice(0, 2)).toEqual(['2026-11-17', '2026-12-01'])
  })
})

describe('a week that is not a date is refused', () => {
  it('400', async () => {
    const loc = await place('Bad Week Co')
    const s = await (await createSchedule(body(tuesdays(loc.id, '2026-11-10', 200)))).json()
    expect((await putSchedule(body({ cadenceAnchor: 'next week' }, 'PUT'), ctx(s.id))).status).toBe(400)
  })
})
