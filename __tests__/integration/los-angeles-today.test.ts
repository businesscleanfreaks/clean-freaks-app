/**
 * "Today" always means today in Los Angeles.
 *
 * The server runs on UTC, so from 5 PM in Los Angeles (4 PM in winter) it had
 * already moved on to tomorrow: a pause or a change starting "today" was
 * refused as being in the past, and the nightly job (05:00 UTC, 10 PM the
 * evening before in Los Angeles) marked that evening's cleans completed.
 *
 * Sign-off checklist 4: "Pause or schedule a break in the evening: it works
 * for 'today' (Los Angeles time) after 5 PM." Audit CF-05 regression test:
 * "a 10 PM Pacific visit is still SCHEDULED after the 05:00 UTC run".
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { POST as pauseSchedule } from '@/app/api/schedules/[id]/pause/route'
import { POST as changeGoingForward } from '@/app/api/schedules/[id]/change-going-forward/route'
import { GET as autoComplete } from '@/app/api/jobs/auto-complete/route'
import { hasHappened } from '@/lib/business-time'

/** Thursday, October 15, 2026, at 6:30 PM in Los Angeles (already the 16th in UTC). */
const EVENING_OCT_15 = new Date('2026-10-16T01:30:00.000Z')
/** The nightly run: 05:00 UTC on the 16th, which is 10 PM on the 15th in Los Angeles. */
const NIGHTLY_RUN = new Date('2026-10-16T05:00:00.000Z')
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

const req = (body: unknown) =>
  new Request('http://test/api/schedules/test', { method: 'POST', body: JSON.stringify(body) })

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

/** A weekly Thursday clean that started at the beginning of October. */
async function thursdayClient() {
  const sub = await prisma.subcontractor.create({ data: { name: 'Evening Cleaner' } })
  const client = await prisma.client.create({
    data: { name: 'Evening Client', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' },
  })
  const location = await prisma.location.create({
    data: { clientId: client.id, name: 'Evening Site', address: '1 Main St' },
  })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: sub.id,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([4]),
      timeType: 'SPECIFIC',
      startTime: '19:00',
      defaultClientRate: 120,
      defaultSubcontractorRate: 80,
      startDate: noon('2026-10-01'),
    },
  })
  await regenerateJobsForSchedule(schedule.id)
  return { sub, location, schedule }
}

describe('in the evening in Los Angeles', () => {
  it('a pause can start today', async () => {
    vi.setSystemTime(EVENING_OCT_15)
    const { schedule } = await thursdayClient()

    const res = await pauseSchedule(
      req({ pauseFrom: '2026-10-15', indefinite: true, billing: 'reduce' }),
      { params: { id: schedule.id } },
    )

    expect(res.status).toBe(200)
  })

  it('a break can start today', async () => {
    vi.setSystemTime(EVENING_OCT_15)
    const { schedule } = await thursdayClient()

    const res = await pauseSchedule(
      req({ pauseFrom: '2026-10-15', pauseTo: '2026-10-29', breakName: 'Fall break', billing: 'reduce' }),
      { params: { id: schedule.id } },
    )

    expect(res.status).toBe(200)
  })

  it('a change going forward can start today', async () => {
    vi.setSystemTime(EVENING_OCT_15)
    const { sub, location, schedule } = await thursdayClient()

    const res = await changeGoingForward(
      req({
        locationId: location.id,
        frequency: 'WEEKLY',
        daysOfWeek: JSON.stringify([4]),
        monthlyPattern: null,
        startDate: '2026-10-15',
        endDate: null,
        defaultClientRate: 140,
        defaultSubcontractorRate: 90,
        clientPayType: 'PER_CLEAN',
        subcontractorPayType: 'PER_CLEAN',
        subcontractorId: sub.id,
        timeType: 'SPECIFIC',
        startTime: '19:00',
        startWindowBegin: null,
        startWindowEnd: null,
      }),
      { params: { id: schedule.id } },
    )

    expect(res.status).toBe(200)
  })
})

describe('at 10 PM Los Angeles time (no nightly marking since week 3)', () => {
  it("that evening's clean counts on its day, the next day's does not, and nothing is marked", async () => {
    vi.setSystemTime(NIGHTLY_RUN)
    const { location, sub } = await thursdayClient()
    const oneOff = (ymd: string) =>
      prisma.job.create({
        data: {
          locationId: location.id,
          subcontractorId: sub.id,
          date: noon(ymd),
          startTime: '22:00',
          clientRate: 100,
          subcontractorRate: 60,
          status: 'SCHEDULED',
        },
      })
    const tonight = await oneOff('2026-10-15')
    const tomorrow = await oneOff('2026-10-16') // already the 16th in UTC

    const res = await autoComplete(new Request('http://test/api/jobs/auto-complete'))
    expect(res.status).toBe(200)

    const visit = async (id: string) => prisma.job.findUniqueOrThrow({ where: { id } })
    expect((await visit(tonight.id)).status).toBe('SCHEDULED')
    expect(hasHappened(await visit(tonight.id))).toBe(true)
    expect(hasHappened(await visit(tomorrow.id))).toBe(false)
  })
})
