/**
 * What audit test 4 checks, under Josh's rule 1 (2026-09-28): "a clean should
 * never be created before the schedule's actual start date", and "a past clean
 * should not disappear just because something changes later".
 *
 * Audit test 4 set up its history by relying on the app back-filling cleans
 * from the client's start date · which rule 1 now forbids, so that setup can no
 * longer happen. Its point stands and is tested here: a schedule edit never
 * deletes or rewrites past cleans, whether they fall inside the schedule or
 * before its start (the live data has such cleans from the old back-fill).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { format } from 'date-fns'
import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { ensureJobsForDateRange } from '@/lib/regenerate-schedule-jobs'
import { invalidateReconciliationCache } from '@/lib/operational-reconciliation'
import { PUT as putSchedule } from '@/app/api/schedules/[id]/route'

beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await prisma.$disconnect()
})

const DAY = 86_400_000
const storageOf = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
}
const TODAY = () => storageOf(format(new Date(), 'yyyy-MM-dd'))
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY)

async function seed(clientStart: Date, scheduleStart: Date) {
  const client = await prisma.client.create({
    data: { name: 'History Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', startDate: clientStart },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Site', address: '1 Main St' } })
  const sub = await prisma.subcontractor.create({ data: { name: 'Cleaner' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: sub.id,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([scheduleStart.getUTCDay()]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: 400,
      defaultSubcontractorRate: 150,
      clientPayType: 'PER_CLEAN',
      subcontractorPayType: 'PER_CLEAN',
      startDate: scheduleStart,
    },
  })
  return { client, location, sub, schedule }
}

const edit = (id: string) =>
  putSchedule(new Request(`http://test/api/schedules/${id}`, { method: 'PUT', body: JSON.stringify({ startTime: '10:00' }) }), {
    params: { id },
  })

describe('rule 1: no clean before a schedule starts', () => {
  it('fills in only from the schedule\'s own start, not the client\'s', async () => {
    const today = TODAY()
    const clientStart = addDays(today, -116)
    const scheduleStart = addDays(clientStart, 56)
    const { schedule } = await seed(clientStart, scheduleStart)
    await ensureJobsForDateRange({ startDate: clientStart, endDate: today })
    const before = await prisma.job.count({ where: { scheduleId: schedule.id, date: { lt: scheduleStart } } })
    const from = await prisma.job.count({ where: { scheduleId: schedule.id, date: { gte: scheduleStart } } })
    expect(before).toBe(0)
    expect(from).toBeGreaterThan(5)
  })
})

describe('a schedule edit keeps the past', () => {
  it('keeps a past clean and its one-off changes', async () => {
    const today = TODAY()
    const start = addDays(today, -60)
    const { location, schedule } = await seed(start, start)
    await ensureJobsForDateRange({ startDate: start, endDate: today })
    const past = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { lt: today } }, orderBy: { date: 'asc' } })
    expect(past.length).toBeGreaterThan(4)
    const target = past[2]
    await prisma.job.update({ where: { id: target.id }, data: { clientRate: 0, notes: 'No access - key missing' } })

    const res = await edit(schedule.id)
    expect(res.status).toBe(200)

    invalidateReconciliationCache()
    await ensureJobsForDateRange({ startDate: start, endDate: today })
    const sameDay = await prisma.job.findMany({ where: { locationId: location.id, date: target.date } })
    expect(sameDay).toHaveLength(1)
    expect(sameDay[0]).toMatchObject({ id: target.id, clientRate: 0, notes: 'No access - key missing' })
    expect(await prisma.job.count({ where: { scheduleId: schedule.id, date: { lt: today } } })).toBe(past.length)
  })

  it('keeps cleans dated before the schedule\'s start, as the old back-fill left them', async () => {
    const today = TODAY()
    const scheduleStart = addDays(today, -30)
    const { location, schedule } = await seed(addDays(today, -120), scheduleStart)
    // Written directly: the app no longer creates these, but live data has them.
    const legacy = await prisma.job.create({
      data: {
        locationId: location.id, scheduleId: schedule.id, date: addDays(scheduleStart, -14),
        clientRate: 400, subcontractorRate: 150, status: 'COMPLETED', notes: 'Earlier clean',
      },
    })

    const res = await edit(schedule.id)
    expect(res.status).toBe(200)
    expect(await prisma.job.findUnique({ where: { id: legacy.id } })).toMatchObject({ notes: 'Earlier clean', clientRate: 400 })
  })
})
