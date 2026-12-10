/**
 * Week 3 item 12, trials: a trial with an end date stops after its last day,
 * and turning it into regular service continues it without gaps or
 * duplicates. The trial's own cleans keep the trial price, a trial that has
 * already ended is not back-filled with cleans that never happened, and the
 * client is no longer listed as a trial.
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
import { POST as convertTrial } from '@/app/api/schedules/[id]/convert-trial/route'

const day = (m: number, d: number) => new Date(Date.UTC(2026, m - 1, d, 12, 0, 0))
const ymd = (d: Date) => d.toISOString().slice(0, 10)
const setToday = (m: number, d: number) => vi.setSystemTime(new Date(Date.UTC(2026, m - 1, d, 17, 0, 0)))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  setToday(9, 10)
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

/** A two-week trial on Tuesdays, Sep 1 and 8, at $150 a clean ($90 to the cleaner). */
async function seedTrial() {
  const client = await prisma.client.create({
    data: {
      name: 'Trial Studio', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', startDate: day(9, 1),
      notes: 'TRIAL CLIENT — 2 weeks trial\nGate code 1234',
    },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Studio', address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Trial Cleaner' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(9, 1).getUTCDay()]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 150, defaultSubcontractorRate: 90,
      clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: day(9, 1), endDate: day(9, 14),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  await ensureOperationalDataForDateRange({ startDate: day(9, 1), endDate: day(10, 31), surface: 'calendar', force: true })
  return { client, location, schedule }
}

const visitsAt = async (locationId: string) =>
  (await prisma.job.findMany({ where: { locationId }, orderBy: { date: 'asc' } }))
    .filter(v => v.date <= day(10, 31))
    .map(v => `${ymd(v.date)} $${v.clientRate}`)

const convert = (id: string, body: object = {}) =>
  convertTrial(new Request(`http://test/api/schedules/${id}/convert-trial`, { method: 'POST', body: JSON.stringify(body) }), { params: { id } })

describe('a trial', () => {
  it('stops after its last day', async () => {
    const { location } = await seedTrial()
    expect(await visitsAt(location.id)).toEqual(['2026-09-01 $150', '2026-09-08 $150'])
  })

  it('continues the day after its last day when converted before it ends, at the new price', async () => {
    const { client, location, schedule } = await seedTrial()
    const res = await convert(schedule.id, { defaultClientRate: 120 })
    expect(res.status).toBe(200)

    expect(await visitsAt(location.id)).toEqual([
      '2026-09-01 $150', '2026-09-08 $150',
      '2026-09-15 $120', '2026-09-22 $120', '2026-09-29 $120',
      '2026-10-06 $120', '2026-10-13 $120', '2026-10-20 $120', '2026-10-27 $120',
    ])
    const notes = (await prisma.client.findUniqueOrThrow({ where: { id: client.id } })).notes
    expect(notes).toBe('Gate code 1234')
  })

  it('starts from today, not back-filled, when converted after it ended', async () => {
    const { location, schedule } = await seedTrial()
    setToday(9, 24)
    const res = await convert(schedule.id)
    expect(res.status).toBe(200)

    // Sep 15 and 22 never happened: no cleans there, so nothing to bill or pay.
    expect(await visitsAt(location.id)).toEqual([
      '2026-09-01 $150', '2026-09-08 $150',
      '2026-09-29 $150', '2026-10-06 $150', '2026-10-13 $150', '2026-10-20 $150', '2026-10-27 $150',
    ])
  })

  it('can start regular service on a later date chosen', async () => {
    const { location, schedule } = await seedTrial()
    const res = await convert(schedule.id, { startDate: '2026-10-01' })
    expect(res.status).toBe(200)
    expect((await visitsAt(location.id)).map(v => v.slice(0, 10))).toEqual([
      '2026-09-01', '2026-09-08', '2026-10-06', '2026-10-13', '2026-10-20', '2026-10-27',
    ])
  })

  it('refuses a schedule that has no trial end date', async () => {
    const { schedule } = await seedTrial()
    await prisma.schedule.update({ where: { id: schedule.id }, data: { endDate: null } })
    expect((await convert(schedule.id)).status).toBe(400)
  })
})
