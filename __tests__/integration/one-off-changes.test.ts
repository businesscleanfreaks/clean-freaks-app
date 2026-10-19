/**
 * Schedule edits keep one-off changes.
 *
 * A moved clean, a substitute, a one-visit price, a skipped clean and notes
 * all stay as they are when the schedule is saved, changed going forward,
 * paused or restarted. Every schedule edit used to delete the future visits
 * and rebuild them from the pattern, so those changes vanished (audit CF-03),
 * and a split brought skipped visits back and doubled ones already invoiced
 * (audit CF-04).
 *
 * Sign-off checklist 3: change the rate from a date, change days or time from
 * a date, save without changing anything, every-two-weeks after a change, and
 * "The February test". Checklist 2: one-visit price change (Hyena at $180).
 *
 * The clock is pinned to Monday, January 12, 2026, so February is ahead.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { diffScheduleChange, regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { PUT as putSchedule } from '@/app/api/schedules/[id]/route'
import { POST as pauseSchedule } from '@/app/api/schedules/[id]/pause/route'
import { POST as changeGoingForward } from '@/app/api/schedules/[id]/change-going-forward/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { POST as applyRateForward } from '@/app/api/jobs/[id]/apply-rate-forward/route'

const TODAY = new Date('2026-01-12T18:00:00.000Z') // Monday, 10 AM in Los Angeles
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const req = (body: unknown, method: 'PUT' | 'POST' = 'POST') =>
  new Request('http://test/api/test', { method, body: JSON.stringify(body) })

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

/** A Wednesday client that started January 7: weekly, or every two weeks. */
async function wednesdayClient(frequency: 'WEEKLY' | 'BI_WEEKLY' = 'WEEKLY') {
  const client = await prisma.client.create({
    data: { name: 'Hyena Rehab', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' },
  })
  const location = await prisma.location.create({
    data: { clientId: client.id, name: 'Hyena Rehab', address: '4610 Valley Blvd' },
  })
  const maggie = await prisma.subcontractor.create({ data: { name: 'Maggie' } })
  const ana = await prisma.subcontractor.create({ data: { name: 'Ana Lina' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: maggie.id,
      frequency,
      daysOfWeek: JSON.stringify([3]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: 140,
      defaultSubcontractorRate: 90,
      clientPayType: 'PER_CLEAN',
      subcontractorPayType: 'PER_CLEAN',
      startDate: noon('2026-01-07'),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  return { client, location, schedule, maggie, ana }
}

const visitOn = async (locationId: string, ymd: string) => {
  const visits = await prisma.job.findMany({ where: { locationId, date: noon(ymd) } })
  expect(visits.length, `visits on ${ymd}`).toBeLessThanOrEqual(1)
  return visits[0] ?? null
}

const editVisit = async (locationId: string, ymd: string, changes: Record<string, unknown>) => {
  const visit = await visitOn(locationId, ymd)
  expect(visit, `a visit on ${ymd}`).not.toBeNull()
  const res = await putJob(req(changes, 'PUT'), { params: Promise.resolve({ id: visit!.id }) })
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(200)
  return visit!
}

/** The schedule as the edit form sends it, with any changes on top. */
const scheduleForm = (s: Awaited<ReturnType<typeof wednesdayClient>>, changes: Record<string, unknown> = {}) => ({
  locationId: s.location.id,
  frequency: s.schedule.frequency,
  daysOfWeek: JSON.stringify([3]),
  monthlyPattern: null,
  startDate: '2026-01-07',
  endDate: null,
  defaultClientRate: 140,
  defaultSubcontractorRate: 90,
  clientPayType: 'PER_CLEAN',
  subcontractorPayType: 'PER_CLEAN',
  subcontractorId: s.maggie.id,
  timeType: 'SPECIFIC',
  startTime: '09:00',
  startWindowBegin: null,
  startWindowEnd: null,
  ...changes,
})

/** Four one-off changes in February. */
async function februaryOneOffs(s: Awaited<ReturnType<typeof wednesdayClient>>) {
  await editVisit(s.location.id, '2026-02-04', { subcontractorId: s.ana.id }) // substitute
  await editVisit(s.location.id, '2026-02-11', { clientRate: 180 }) // Hyena at $180
  await editVisit(s.location.id, '2026-02-18', { notes: 'Gate code changed' }) // note
  await editVisit(s.location.id, '2026-02-25', { date: '2026-02-26' }) // moved
}

async function expectFebruaryOneOffsKept(locationId: string, anaId: string) {
  expect((await visitOn(locationId, '2026-02-04'))?.subcontractorId).toBe(anaId)
  expect((await visitOn(locationId, '2026-02-11'))?.clientRate).toBe(180)
  expect((await visitOn(locationId, '2026-02-18'))?.notes).toBe('Gate code changed')
  expect(await visitOn(locationId, '2026-02-25')).toBeNull()
  expect((await visitOn(locationId, '2026-02-26'))?.status).toBe('SCHEDULED')
}

describe('the February test', () => {
  it('a skip and a move both stay after the schedule changes going forward', async () => {
    const s = await wednesdayClient()
    await editVisit(s.location.id, '2026-02-11', { status: 'CANCELLED' })
    await editVisit(s.location.id, '2026-02-18', { date: '2026-02-19' })

    const res = await changeGoingForward(
      req(scheduleForm(s, { startDate: '2026-02-01', defaultClientRate: 150 })),
      { params: { id: s.schedule.id } },
    )
    expect(res.status).toBe(200)

    expect((await visitOn(s.location.id, '2026-02-11'))?.status).toBe('CANCELLED')
    expect(await visitOn(s.location.id, '2026-02-18')).toBeNull()
    expect((await visitOn(s.location.id, '2026-02-19'))?.status).toBe('SCHEDULED')
    expect((await visitOn(s.location.id, '2026-02-04'))?.clientRate).toBe(150)
  })

  it('the preview shows the skip as skipped, at its own price, and the move as a one-off', async () => {
    const s = await wednesdayClient()
    await editVisit(s.location.id, '2026-02-11', { status: 'CANCELLED' })
    await editVisit(s.location.id, '2026-02-18', { date: '2026-02-19' })

    const diff = await diffScheduleChange(s.schedule.id, { startDate: '2026-02-01', defaultClientRate: 150 })
    const row = (iso: string) => diff.rows.find(r => r.iso === iso)

    expect(row('2026-02-11')).toMatchObject({ kind: 'kept', skipped: true, clientRate: 140, cleaner: 'Maggie' })
    expect(row('2026-02-19')).toMatchObject({ kind: 'modified', oneOff: true, clientRate: 150 })
    expect(row('2026-02-04')).toMatchObject({ kind: 'modified', clientRate: 150 })
    expect(row('2026-02-04')?.skipped).toBeUndefined()
  })
})

describe('one-off changes survive', () => {
  it('saving the schedule', async () => {
    const s = await wednesdayClient()
    await februaryOneOffs(s)

    const res = await putSchedule(req(scheduleForm(s), 'PUT'), { params: { id: s.schedule.id } })
    expect(res.status).toBe(200)

    await expectFebruaryOneOffsKept(s.location.id, s.ana.id)
  })

  it('a break later in the year', async () => {
    const s = await wednesdayClient()
    await februaryOneOffs(s)

    const res = await pauseSchedule(
      req({ pauseFrom: '2026-03-02', pauseTo: '2026-03-15', breakName: 'Spring break', billing: 'reduce' }),
      { params: { id: s.schedule.id } },
    )
    expect(res.status).toBe(200)

    await expectFebruaryOneOffsKept(s.location.id, s.ana.id)
  })

  it('a break that ends before them', async () => {
    const s = await wednesdayClient()
    await februaryOneOffs(s)

    const res = await pauseSchedule(
      req({ pauseFrom: '2026-01-19', pauseTo: '2026-02-01', breakName: 'Winter break', billing: 'reduce' }),
      { params: { id: s.schedule.id } },
    )
    expect(res.status).toBe(200)

    await expectFebruaryOneOffsKept(s.location.id, s.ana.id)
    expect(await visitOn(s.location.id, '2026-01-21')).toBeNull()
    expect(await visitOn(s.location.id, '2026-01-28')).toBeNull()
  })

  it('a change of days and time going forward', async () => {
    const s = await wednesdayClient()
    await februaryOneOffs(s)

    const res = await changeGoingForward(
      req(scheduleForm(s, { startDate: '2026-02-01', daysOfWeek: JSON.stringify([4]), startTime: '10:00' })),
      { params: { id: s.schedule.id } },
    )
    expect(res.status).toBe(200)

    await expectFebruaryOneOffsKept(s.location.id, s.ana.id)
    // Visits nobody changed move to the new day and time.
    expect(await visitOn(s.location.id, '2026-03-04')).toBeNull()
    expect((await visitOn(s.location.id, '2026-03-05'))?.startTime).toBe('10:00')
    // A one-off visit takes the new time too, since its time was never changed.
    expect((await visitOn(s.location.id, '2026-02-11'))?.startTime).toBe('10:00')
  })
})

describe('a rate change going forward', () => {
  it('reaches visits nobody changed, and visits with only a substitute, but not a one-visit price', async () => {
    const s = await wednesdayClient()
    await editVisit(s.location.id, '2026-02-04', { subcontractorId: s.ana.id })
    await editVisit(s.location.id, '2026-02-11', { clientRate: 180 })

    const res = await changeGoingForward(
      req(scheduleForm(s, { startDate: '2026-02-01', defaultClientRate: 160 })),
      { params: { id: s.schedule.id } },
    )
    expect(res.status).toBe(200)

    expect(await visitOn(s.location.id, '2026-01-28')).toMatchObject({ clientRate: 140 })
    expect(await visitOn(s.location.id, '2026-02-04')).toMatchObject({ clientRate: 160, subcontractorId: s.ana.id })
    expect(await visitOn(s.location.id, '2026-02-11')).toMatchObject({ clientRate: 180 })
    expect(await visitOn(s.location.id, '2026-02-18')).toMatchObject({ clientRate: 160, subcontractorId: s.maggie.id })
  })

  it('"apply to all future cleans" leaves a one-visit price alone', async () => {
    const s = await wednesdayClient()
    await editVisit(s.location.id, '2026-02-11', { clientRate: 180 })
    const from = await visitOn(s.location.id, '2026-02-04')

    const res = await applyRateForward(req({ clientRate: 125 }), { params: { id: from!.id } })
    expect(res.status).toBe(200)

    expect((await visitOn(s.location.id, '2026-02-04'))?.clientRate).toBe(125)
    expect((await visitOn(s.location.id, '2026-02-11'))?.clientRate).toBe(180)
    expect((await visitOn(s.location.id, '2026-02-18'))?.clientRate).toBe(125)
  })
})

describe('splitting a schedule (audit CF-04)', () => {
  it('does not bring a skipped visit back', async () => {
    const s = await wednesdayClient()
    await editVisit(s.location.id, '2026-02-11', { status: 'CANCELLED' })

    await changeGoingForward(req(scheduleForm(s, { startDate: '2026-02-01', defaultClientRate: 150 })), { params: { id: s.schedule.id } })

    const onTheDay = await prisma.job.findMany({ where: { locationId: s.location.id, date: noon('2026-02-11') } })
    expect(onTheDay.map(v => v.status)).toEqual(['CANCELLED'])
  })

  it('does not build a second visit next to one already on a sent invoice', async () => {
    const s = await wednesdayClient()
    const invoiced = await visitOn(s.location.id, '2026-02-18')
    await prisma.invoice.create({
      data: {
        invoiceNumber: 'INV-PREPAID-1',
        clientId: s.client.id,
        totalAmount: 140,
        status: 'SENT',
        lineItems: { create: { jobId: invoiced!.id, description: 'Prepaid clean', amount: 140, serviceDate: invoiced!.date } },
      },
    })
    await prisma.job.update({ where: { id: invoiced!.id }, data: { invoiced: true } })

    await changeGoingForward(req(scheduleForm(s, { startDate: '2026-02-01', defaultClientRate: 150 })), { params: { id: s.schedule.id } })

    const onTheDay = await prisma.job.findMany({ where: { locationId: s.location.id, date: noon('2026-02-18') } })
    expect(onTheDay.map(v => v.id)).toEqual([invoiced!.id])
  })
})

describe('saving a schedule without changing anything', () => {
  it('changes nothing', async () => {
    const s = await wednesdayClient()
    await februaryOneOffs(s)
    const snapshot = async () =>
      (await prisma.job.findMany({ where: { locationId: s.location.id }, orderBy: { date: 'asc' } })).map(v => ({
        id: v.id, date: v.date.toISOString(), status: v.status, clientRate: v.clientRate,
        subcontractorRate: v.subcontractorRate, subcontractorId: v.subcontractorId, startTime: v.startTime, notes: v.notes,
      }))
    const before = await snapshot()

    const res = await putSchedule(req(scheduleForm(s), 'PUT'), { params: { id: s.schedule.id } })
    expect(res.status).toBe(200)

    expect(await snapshot()).toEqual(before)
  })
})

describe('every-two-weeks clients keep their weeks', () => {
  // Visits on January 7, 21, February 4, 18, March 4, 18...
  it('after a change going forward', async () => {
    const s = await wednesdayClient('BI_WEEKLY')
    await changeGoingForward(req(scheduleForm(s, { startDate: '2026-02-09', defaultClientRate: 150 })), { params: { id: s.schedule.id } })

    expect(await visitOn(s.location.id, '2026-02-11')).toBeNull()
    expect((await visitOn(s.location.id, '2026-02-18'))?.clientRate).toBe(150)
    expect(await visitOn(s.location.id, '2026-02-25')).toBeNull()
    expect(await visitOn(s.location.id, '2026-03-04')).not.toBeNull()
  })

  it('after a break', async () => {
    const s = await wednesdayClient('BI_WEEKLY')
    await pauseSchedule(
      req({ pauseFrom: '2026-02-02', pauseTo: '2026-02-08', breakName: 'Week off', billing: 'reduce' }),
      { params: { id: s.schedule.id } },
    )

    expect(await visitOn(s.location.id, '2026-02-04')).toBeNull()
    expect(await visitOn(s.location.id, '2026-02-11')).toBeNull()
    expect(await visitOn(s.location.id, '2026-02-18')).not.toBeNull()
    expect(await visitOn(s.location.id, '2026-03-04')).not.toBeNull()
  })
})
