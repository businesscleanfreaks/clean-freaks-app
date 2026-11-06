import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('@/lib/cron-auth', () => ({ authorizeCron: () => true }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { POST as pauseRoute, DELETE as undoRoute } from '@/app/api/schedules/[id]/pause/route'
import { POST as restartRoute } from '@/app/api/schedules/[id]/pause/restart/route'
import { PUT as putClient } from '@/app/api/clients/[id]/route'
import { PUT as putSchedule } from '@/app/api/schedules/[id]/route'
import { POST as autoGenerate } from '@/app/api/jobs/auto-generate/route'
import { POST as autoComplete } from '@/app/api/jobs/auto-complete/route'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { calculateScheduleDates } from '@/lib/schedule-dates'

/**
 * Josh's sign-off checklist, section 4: pauses, breaks and stopping.
 * Each `describe` is one line of the checklist.
 *
 * Today is Monday Nov 2, 2026, noon in Los Angeles, unless a test says otherwise.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const iso = (d: Date) => d.toISOString().slice(0, 10)
const json = (body: unknown) => new Request('http://test', { method: 'POST', body: JSON.stringify(body) })
const put = (body: unknown) => new Request('http://test', { method: 'PUT', body: JSON.stringify(body) })
const ctx = (id: string) => ({ params: { id } })
const cron = () => new Request('http://test', { method: 'POST' })

function at(isoMoment: string) {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(isoMoment))
}

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  at('2026-11-02T20:00:00.000Z')
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

interface SeedOpts {
  frequency?: string
  days?: number[]
  start?: string
  clientPay?: 'FLAT_RATE' | 'PER_CLEAN'
  cleanerPay?: 'FLAT_RATE' | 'PER_CLEAN'
}

async function seed(label: string, o: SeedOpts = {}) {
  const client = await prisma.client.create({ data: { name: label, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name: label, address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: `${label} cleaner` } })
  const substitute = await prisma.subcontractor.create({ data: { name: `${label} substitute` } })
  const start = o.start ?? '2026-09-07'
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: o.frequency ?? 'WEEKLY',
      daysOfWeek: JSON.stringify(o.days ?? [1]), timeType: 'SPECIFIC', startTime: '09:00',
      defaultClientRate: 100, defaultSubcontractorRate: 60,
      clientPayType: o.clientPay ?? 'PER_CLEAN', subcontractorPayType: o.cleanerPay ?? 'PER_CLEAN',
      startDate: noon(start), cadenceAnchor: noon(start),
    },
  })
  // Past visits, done (a rebuild never makes visits before today); then the
  // future as the app builds it.
  const past = calculateScheduleDates({
    frequency: schedule.frequency, cadenceAnchor: schedule.cadenceAnchor, startDate: schedule.startDate,
    daysOfWeek: schedule.daysOfWeek, monthlyPattern: null, customDates: null, excludedDates: null, endDate: null,
  }, noon('2026-11-01'))
  await prisma.job.createMany({
    data: past.map(date => ({
      locationId: location.id, scheduleId: schedule.id, subcontractorId: cleaner.id, date,
      startTime: '09:00', clientRate: 100, subcontractorRate: 60, status: 'COMPLETED',
    })),
  })
  await regenerateJobsForSchedule(schedule.id)
  return { client, location, cleaner, substitute, schedule }
}

/** Every visit at a location, on any interval: day, status and the facts a change could alter. */
async function visits(locationId: string) {
  const rows = await prisma.job.findMany({ where: { locationId }, orderBy: { date: 'asc' } })
  return rows.map(j => ({
    day: iso(j.date), status: j.status, cleaner: j.subcontractorId, time: j.startTime,
    rate: j.clientRate, notes: j.notes, overrides: [...j.overrides].sort(),
  }))
}
const days = async (locationId: string, status = 'SCHEDULED') =>
  (await visits(locationId)).filter(v => v.status === status).map(v => v.day)

/** A visit somebody changed on its own. */
async function change(scheduleId: string, day: string, data: Record<string, unknown>, overrides: string[]) {
  const job = await prisma.job.findUniqueOrThrow({ where: { unique_schedule_date: { scheduleId, date: noon(day) } } })
  await prisma.job.update({ where: { id: job.id }, data: { ...data, overrides } })
}
async function skip(scheduleId: string, day: string) {
  const job = await prisma.job.findUniqueOrThrow({ where: { unique_schedule_date: { scheduleId, date: noon(day) } } })
  await prisma.job.update({ where: { id: job.id }, data: { status: 'CANCELLED' } })
}

/** Past visits are marked done, as the nightly job does. */
async function completePast(locationId: string) {
  await prisma.job.updateMany({ where: { locationId, date: { lt: noon('2026-11-02') }, status: 'SCHEDULED' }, data: { status: 'COMPLETED' } })
}

describe('open-ended pause: nothing after the start date until a restart is set', () => {
  it('removes every visit from the start and nothing brings them back', async () => {
    const c = await seed('Open Pause Co')
    await completePast(c.location.id)
    const before = (await visits(c.location.id)).filter(v => v.day < '2026-11-09')

    const res = await pauseRoute(json({ pauseFrom: '2026-11-09', indefinite: true }), ctx(c.schedule.id))
    expect(res.status).toBe(200)
    expect((await days(c.location.id)).filter(d => d >= '2026-11-09')).toEqual([])

    // The nightly fill, the nightly completion and a rebuild change nothing.
    await autoGenerate(cron())
    await regenerateJobsForSchedule(c.schedule.id)
    at('2026-11-20T20:00:00.000Z')
    await autoComplete(cron())
    await autoGenerate(cron())
    const after = await visits(c.location.id)
    expect(after.filter(v => v.day >= '2026-11-09')).toEqual([])
    // Before the pause, nothing changed (Nov 2 is today, still scheduled, then done by the nightly job).
    expect(after.filter(v => v.day < '2026-11-02')).toEqual(before.filter(v => v.day < '2026-11-02'))
  })

  it('a restart brings visits back from the restart date only', async () => {
    const c = await seed('Restart Co')
    await pauseRoute(json({ pauseFrom: '2026-11-09', indefinite: true }), ctx(c.schedule.id))
    const res = await restartRoute(json({ restartDate: '2026-12-01' }), ctx(c.schedule.id))
    expect(res.status).toBe(200)
    const future = (await days(c.location.id)).filter(d => d >= '2026-11-09')
    expect(future[0]).toBe('2026-12-07')
    expect(future.every(d => d >= '2026-12-01')).toBe(true)
    await autoGenerate(cron())
    expect((await days(c.location.id)).filter(d => d >= '2026-11-09' && d < '2026-12-01')).toEqual([])
  })

  it('a restart before today or before the pause is refused', async () => {
    const c = await seed('Early Restart Co')
    await pauseRoute(json({ pauseFrom: '2026-11-09', indefinite: true }), ctx(c.schedule.id))
    expect((await restartRoute(json({ restartDate: '2026-11-01' }), ctx(c.schedule.id))).status).toBe(400)
    expect((await restartRoute(json({ restartDate: '2026-11-09' }), ctx(c.schedule.id))).status).toBe(400)
  })
})

describe('break with dates: nothing during it, service picks back up, alternating weeks and exceptions kept', () => {
  it('an every-two-weeks client comes back on its usual weeks, with its skips and changes', async () => {
    // Every other Monday from Sep 7: ... Nov 2, Nov 16, Nov 30, Dec 14, Dec 28.
    const c = await seed('Alternating Co', { frequency: 'BI_WEEKLY' })
    await skip(c.schedule.id, '2026-12-14')
    await change(c.schedule.id, '2026-12-28', { subcontractorId: c.substitute.id }, ['cleaner'])
    await change(c.schedule.id, '2026-11-02', { startTime: '10:00' }, ['time'])

    const res = await pauseRoute(json({ pauseFrom: '2026-11-10', pauseTo: '2026-11-25', breakName: 'Thanksgiving' }), ctx(c.schedule.id))
    expect(res.status).toBe(200)
    await autoGenerate(cron())

    const all = await visits(c.location.id)
    const scheduled = all.filter(v => v.status === 'SCHEDULED').map(v => v.day)
    expect(scheduled).not.toContain('2026-11-16') // inside the break
    expect(scheduled).toContain('2026-11-30') // picks back up
    expect(scheduled).not.toContain('2026-11-23')
    expect(scheduled).not.toContain('2026-12-07') // never the off weeks
    expect(scheduled).not.toContain('2026-12-21')
    expect(all.find(v => v.day === '2026-12-14')?.status).toBe('CANCELLED') // the skip stays a skip
    expect(all.find(v => v.day === '2026-12-28')?.cleaner).toBe(c.substitute.id) // the substitute stays
    expect(all.find(v => v.day === '2026-11-02')?.time).toBe('10:00') // a change before the break stays
  })
})

describe('undo a pause: everything goes back, and it can be paused again', () => {
  it('a break with a changed visit inside it, a skip and a substitute after it', async () => {
    const c = await seed('Undo Co')
    await change(c.schedule.id, '2026-11-16', { startTime: '11:00', notes: 'Gate code changes this week' }, ['time'])
    await skip(c.schedule.id, '2026-12-07')
    await change(c.schedule.id, '2026-12-14', { subcontractorId: c.substitute.id }, ['cleaner'])
    const before = await visits(c.location.id)

    const paused = await pauseRoute(json({ pauseFrom: '2026-11-09', pauseTo: '2026-11-29' }), ctx(c.schedule.id))
    expect(paused.status).toBe(200)
    expect((await days(c.location.id))).not.toContain('2026-11-16')

    const undone = await undoRoute(new Request('http://test', { method: 'DELETE' }), ctx(c.schedule.id))
    expect(undone.status).toBe(200)
    expect(await visits(c.location.id)).toEqual(before)
    expect(await prisma.schedule.count({ where: { locationId: c.location.id } })).toBe(1)
    const s = await prisma.schedule.findUniqueOrThrow({ where: { id: c.schedule.id } })
    expect(s).toMatchObject({ endDate: null, pauseFrom: null, pauseTo: null, pauseKind: null, pauseResumeId: null })

    // And it can be paused again.
    const again = await pauseRoute(json({ pauseFrom: '2026-11-09', pauseTo: '2026-11-15' }), ctx(c.schedule.id))
    expect(again.status).toBe(200)
  })

  it('an open-ended pause, undone after its restart was set', async () => {
    const c = await seed('Undo Restart Co')
    await skip(c.schedule.id, '2026-12-21')
    const before = await visits(c.location.id)
    await pauseRoute(json({ pauseFrom: '2026-11-09', indefinite: true }), ctx(c.schedule.id))
    await restartRoute(json({ restartDate: '2026-12-01' }), ctx(c.schedule.id))
    expect((await undoRoute(new Request('http://test', { method: 'DELETE' }), ctx(c.schedule.id))).status).toBe(200)
    expect(await visits(c.location.id)).toEqual(before)
  })

  it('a service that had an end date gets it back', async () => {
    const c = await seed('Ending Co')
    await putSchedule(put({ endDate: '2026-12-31' }), ctx(c.schedule.id))
    await pauseRoute(json({ pauseFrom: '2026-11-09', indefinite: true }), ctx(c.schedule.id))
    await undoRoute(new Request('http://test', { method: 'DELETE' }), ctx(c.schedule.id))
    const s = await prisma.schedule.findUniqueOrThrow({ where: { id: c.schedule.id } })
    expect(iso(s.endDate!)).toBe('2026-12-31')
  })
})

describe('pause or break in the evening: "today" is the Los Angeles day after 5 PM', () => {
  it('Monday 6:30 PM in Los Angeles is already Tuesday in UTC; a pause from Monday still works', async () => {
    const c = await seed('Evening Co')
    at('2026-11-03T02:30:00.000Z') // Mon Nov 2, 6:30 PM in Los Angeles
    const res = await pauseRoute(json({ pauseFrom: '2026-11-02', indefinite: true }), ctx(c.schedule.id))
    expect(res.status).toBe(200)
    expect((await days(c.location.id)).filter(d => d >= '2026-11-02')).toEqual([])
  })

  it('a break starting today in the evening works too', async () => {
    const c = await seed('Evening Break Co')
    at('2026-11-03T02:30:00.000Z')
    const res = await pauseRoute(json({ pauseFrom: '2026-11-02', pauseTo: '2026-11-08' }), ctx(c.schedule.id))
    expect(res.status).toBe(200)
    const future = (await days(c.location.id)).filter(d => d >= '2026-11-02')
    expect(future[0]).toBe('2026-11-09')
  })
})

describe('stop a client: future visits go, nothing in the past changes', () => {
  it('every service and one-off visit from today, at every location', async () => {
    const c = await seed('Stop Co')
    await completePast(c.location.id)
    const second = await prisma.location.create({ data: { clientId: c.client.id, name: 'Annex', address: '2 Main St' } })
    const annex = await prisma.schedule.create({
      data: {
        locationId: second.id, subcontractorId: c.cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([4]),
        timeType: 'SPECIFIC', startTime: '18:00', defaultClientRate: 80, defaultSubcontractorRate: 50,
        clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: noon('2026-10-01'),
      },
    })
    await regenerateJobsForSchedule(annex.id)
    await prisma.job.create({ data: { locationId: second.id, date: noon('2026-11-20'), clientRate: 300, subcontractorRate: 150 } })
    const pastBefore = [...await visits(c.location.id), ...await visits(second.id)].filter(v => v.day < '2026-11-02')

    const res = await putClient(put({ isActive: false }), ctx(c.client.id))
    expect(res.status).toBe(200)
    const after = [...await visits(c.location.id), ...await visits(second.id)]
    expect(after.filter(v => v.day >= '2026-11-02' && v.status !== 'CANCELLED')).toEqual([])
    expect(after.filter(v => v.day < '2026-11-02')).toEqual(pastBefore)
    expect((await prisma.client.findUniqueOrThrow({ where: { id: c.client.id } })).isActive).toBe(false)

    await autoGenerate(cron())
    expect([...await days(c.location.id), ...await days(second.id)].filter(d => d >= '2026-11-02')).toEqual([])
  })
})

describe('restart a stopped or paused client: visits come back from the restart date only', () => {
  it('from a later date, on the usual weeks, with skips kept, and only the services the stop paused', async () => {
    const c = await seed('Restart Client Co', { frequency: 'BI_WEEKLY' })
    // A second service there that was already stopped on its own: it stays stopped.
    const windows = await prisma.schedule.create({
      data: {
        locationId: c.location.id, frequency: 'MONTHLY', monthlyPattern: JSON.stringify({ type: 'FIXED_DATES', dates: [15] }),
        timeType: 'SPECIFIC', startTime: '08:00', defaultClientRate: 90, defaultSubcontractorRate: 0,
        clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: noon('2026-08-01'), isActive: false,
      },
    })
    await skip(c.schedule.id, '2026-12-28')

    await putClient(put({ isActive: false }), ctx(c.client.id))
    const res = await putClient(put({ isActive: true, restartFrom: '2026-12-01' }), ctx(c.client.id))
    expect(res.status).toBe(200)
    await autoGenerate(cron())

    const all = await visits(c.location.id)
    const scheduled = all.filter(v => v.status === 'SCHEDULED' && v.day >= '2026-11-02').map(v => v.day)
    expect(scheduled[0]).toBe('2026-12-14') // Dec 14 is the client's week; Dec 7 is not
    expect(scheduled.every(d => d >= '2026-12-01')).toBe(true)
    expect(all.find(v => v.day === '2026-12-28')?.status).toBe('CANCELLED')
    expect(await prisma.job.count({ where: { scheduleId: windows.id } })).toBe(0)
    expect((await prisma.client.findUniqueOrThrow({ where: { id: c.client.id } })).isActive).toBe(true)
  })

  it('from today', async () => {
    const c = await seed('Restart Today Co')
    at('2026-11-02T20:00:00.000Z')
    await putClient(put({ isActive: false }), ctx(c.client.id))
    at('2026-11-05T20:00:00.000Z')
    await putClient(put({ isActive: true }), ctx(c.client.id))
    const future = (await days(c.location.id)).filter(d => d >= '2026-11-02')
    expect(future[0]).toBe('2026-11-09')
  })

  it('a client stopped the old way (services off, visits cancelled) comes back without the cancelled visits', async () => {
    const c = await seed('Old Stop Co')
    // The old stop: every future visit cancelled, every service switched off.
    await prisma.job.updateMany({ where: { locationId: c.location.id, date: { gte: noon('2026-11-02') } }, data: { status: 'CANCELLED' } })
    await prisma.schedule.update({ where: { id: c.schedule.id }, data: { isActive: false } })
    await prisma.client.update({ where: { id: c.client.id }, data: { isActive: false } })

    const res = await putClient(put({ isActive: true }), ctx(c.client.id))
    expect(res.status).toBe(200)
    const future = (await days(c.location.id)).filter(d => d >= '2026-11-02')
    expect(future.slice(0, 2)).toEqual(['2026-11-02', '2026-11-09'])
  })

  it('a restart before today is refused and the client stays stopped', async () => {
    const c = await seed('Past Restart Co')
    await putClient(put({ isActive: false }), ctx(c.client.id))
    const res = await putClient(put({ isActive: true, restartFrom: '2026-10-01' }), ctx(c.client.id))
    expect(res.status).toBe(400)
    expect((await prisma.client.findUniqueOrThrow({ where: { id: c.client.id } })).isActive).toBe(false)
  })
})
