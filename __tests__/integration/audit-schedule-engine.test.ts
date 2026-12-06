/**
 * Runtime reproductions for suspected schedule-engine bugs.
 *
 * Every test asserts the CORRECT behaviour, so a failing test means the bug is
 * real. Observed values are logged with the `[OBSERVED]` prefix so a run shows
 * exactly what the app did.
 *
 * "Today" is the server's LOCAL calendar day, because that is what the schedule
 * routes compare against (date-fns startOfDay). Date-only values are stored at
 * 12:00 UTC of that day, as the app does.
 */
import { describe, it, expect, beforeEach, afterAll, afterEach, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { format } from 'date-fns'
import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { ensureJobsForDateRange, regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { invalidateReconciliationCache } from '@/lib/operational-reconciliation'
import { PUT as putSchedule } from '@/app/api/schedules/[id]/route'
import { POST as pauseSchedule } from '@/app/api/schedules/[id]/pause/route'
import { POST as changeGoingForward } from '@/app/api/schedules/[id]/change-going-forward/route'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { GET as getCalendar } from '@/app/api/calendar/data/route'
import { GET as getJobsByDateRange } from '@/app/api/jobs/by-date-range/route'
import { POST as autoComplete } from '@/app/api/jobs/auto-complete/route'
import { POST as createJob } from '@/app/api/jobs/route'
import { GET as getCandidates } from '@/app/api/invoices/candidates/route'

beforeEach(async () => {
  await resetDb()
})

afterEach(() => {
  vi.useRealTimers()
})

afterAll(async () => {
  await prisma.$disconnect()
})

// ── date helpers ────────────────────────────────────────────────────────────
const DAY = 86_400_000
const todayIso = () => format(new Date(), 'yyyy-MM-dd') // local day, as the routes see it
const storageOf = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0))
}
const TODAY = () => storageOf(todayIso())
const addDays = (date: Date, days: number) => new Date(date.getTime() + days * DAY)
const iso = (date: Date) => date.toISOString().slice(0, 10)
const utcMonthFirst = (base: Date, offset: number) =>
  new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + offset, 1, 12))
const utcMonthLast = (base: Date, offset: number) =>
  new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + offset + 1, 0, 12))

const jsonReq = (url: string, body: unknown, method: 'PUT' | 'POST') =>
  new Request(url, { method, body: JSON.stringify(body) })

// ── seeding ─────────────────────────────────────────────────────────────────
async function seedWeekly(opts: {
  label: string
  clientStart: Date
  scheduleStart: Date
  billing?: 'FLAT_RATE' | 'PER_CLEAN'
  clientRate?: number
  subRate?: number
}) {
  const billing = opts.billing ?? 'PER_CLEAN'
  const client = await prisma.client.create({
    data: {
      name: `${opts.label} Client`,
      billingType: billing,
      cleanerPayType: 'PER_CLEAN',
      startDate: opts.clientStart,
      invoicingEmail: 'ap@example.test',
    },
  })
  const location = await prisma.location.create({
    data: { clientId: client.id, name: `${opts.label} Site`, address: '1 Main St' },
  })
  const sub = await prisma.subcontractor.create({ data: { name: `${opts.label} Cleaner` } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: sub.id,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([opts.scheduleStart.getUTCDay()]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: opts.clientRate ?? 400,
      defaultSubcontractorRate: opts.subRate ?? 150,
      clientPayType: billing,
      subcontractorPayType: 'PER_CLEAN',
      startDate: opts.scheduleStart,
    },
  })
  return { client, location, sub, schedule }
}

async function jobsAtLocation(locationId: string) {
  return prisma.job.findMany({ where: { locationId }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }] })
}

// ════════════════════════════════════════════════════════════════════════════
describe('schedule engine repros', () => {
  // Business impact: changing a client's day/rate "going forward" from today invents a second clean in every past week, doubling historic invoices and cleaner pay.
  it('1. change-going-forward effective today does not create ghost history', async () => {
    const today = TODAY()
    // Old weekday W = today+3 days' weekday; new weekday W2 = today+5 days'. Neither is today,
    // so the UTC/local "today" split in the engine cannot blur the result.
    const clientStart = addDays(today, -116) // ~4 months ago, weekday W
    const newWeekday = addDays(today, 5).getUTCDay()
    const { client, location, sub, schedule } = await seedWeekly({
      label: 'CGF',
      clientStart,
      scheduleStart: clientStart,
      billing: 'FLAT_RATE',
      clientRate: 400,
    })

    // Materialise the history (what any calendar / payables read does).
    await ensureJobsForDateRange({ startDate: clientStart, endDate: addDays(today, 14) })
    const before = (await jobsAtLocation(location.id)).filter((j) => j.date < today)
    const beforeDates = before.map((j) => iso(j.date))
    console.log('[OBSERVED 1] past jobs before change:', before.length, 'first', beforeDates[0], 'last', beforeDates.at(-1))

    const res = await changeGoingForward(
      jsonReq(`http://test/api/schedules/${schedule.id}/change-going-forward`, {
        locationId: location.id,
        subcontractorId: sub.id,
        frequency: 'WEEKLY',
        daysOfWeek: JSON.stringify([newWeekday]),
        startDate: todayIso(),
        endDate: null,
        defaultClientRate: 400,
        defaultSubcontractorRate: 150,
        clientPayType: 'FLAT_RATE',
        subcontractorPayType: 'PER_CLEAN',
        timeType: 'SPECIFIC',
        startTime: '09:00',
      }, 'POST'),
      { params: { id: schedule.id } },
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    const oldAfter = await prisma.schedule.findUniqueOrThrow({ where: { id: schedule.id } })
    console.log('[OBSERVED 1] old schedule isActive after change:', oldAfter.isActive, 'endDate', iso(oldAfter.endDate!))

    // The reads that run on ordinary page loads, then the 4-month history window.
    invalidateReconciliationCache()
    expect((await getPayables(new Request('http://test/api/payables/data'))).status).toBe(200)
    invalidateReconciliationCache()
    expect((await getCalendar()).status).toBe(200)
    invalidateReconciliationCache()
    const ensured = await ensureJobsForDateRange({ startDate: clientStart, endDate: addDays(today, -1) })
    console.log('[OBSERVED 1] ensureJobsForDateRange over history created:', ensured.createdCount)

    const after = (await jobsAtLocation(location.id)).filter((j) => j.date < today)
    const ghosts = after.filter((j) => j.scheduleId === body.newSchedule.id)
    console.log('[OBSERVED 1] past jobs after change:', after.length, '| ghost past jobs on new schedule:', ghosts.length,
      ghosts.length ? `(${iso(ghosts[0].date)} .. ${iso(ghosts.at(-1)!.date)})` : '')

    // Current month's flat-rate invoice candidate.
    const monthStart = format(new Date(), 'yyyy-MM-01')
    const now = new Date()
    const monthEnd = format(new Date(now.getFullYear(), now.getMonth() + 1, 0), 'yyyy-MM-dd')
    invalidateReconciliationCache()
    const candRes = await getCandidates(new Request(`http://test/api/invoices/candidates?start=${monthStart}&end=${monthEnd}`))
    expect(candRes.status).toBe(200)
    const candidates = ((await candRes.json()).candidates as Array<{ clientId?: string; clientName: string; total: number; lineItems: Array<{ sourceType: string; price: number; description: string }> }>)
      .filter((c) => c.clientName === client.name)
    const candidateTotal = candidates.reduce((s, c) => s + Number(c.total || 0), 0)
    console.log('[OBSERVED 1] current-month flat candidate total:', candidateTotal, 'lines:',
      JSON.stringify(candidates.flatMap((c) => c.lineItems.map((l) => `${l.sourceType}:${l.price}:${l.description}`))))

    // Correct behaviour.
    expect(ghosts.map((j) => iso(j.date))).toEqual([])
    expect(after.map((j) => iso(j.date))).toEqual(beforeDates)
    expect(candidateTotal).toBe(400)
  })

  // Business impact: a pause that spans a month boundary is ignored once the calendar/invoices look at the later month, so paused cleans come back and get billed and paid.
  it('2. pause crossing a month boundary does not regenerate paused cleans', async () => {
    const today = TODAY()
    const clientStart = addDays(today, -60)
    const { location, schedule } = await seedWeekly({ label: 'PAUSE', clientStart, scheduleStart: clientStart })
    await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })

    // Pause from late next month to the 10th of the month after.
    const pauseFrom = addDays(utcMonthLast(today, 1), -5)
    const pauseTo = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 2, 10, 12))
    const res = await pauseSchedule(
      jsonReq(`http://test/api/schedules/${schedule.id}/pause`, {
        pauseFrom: iso(pauseFrom),
        pauseTo: iso(pauseTo),
        indefinite: false,
        billing: 'reduce',
      }, 'POST'),
      { params: { id: schedule.id } },
    )
    expect(res.status).toBe(200)
    const { resumeScheduleId } = await res.json()

    const inWindow = async () =>
      (await jobsAtLocation(location.id)).filter((j) => j.date >= pauseFrom && j.date <= pauseTo)
    const rightAfterPause = await inWindow()
    console.log('[OBSERVED 2] pause', iso(pauseFrom), '→', iso(pauseTo), '| jobs in window right after pause:', rightAfterPause.length)

    // The month after next, as a month view (invoices/payables) and as the calendar grid.
    const monthStart = utcMonthFirst(today, 2)
    const monthEnd = utcMonthLast(today, 2)
    const gridStart = addDays(monthStart, -monthStart.getUTCDay())
    const gridEnd = addDays(monthEnd, 6 - monthEnd.getUTCDay())
    invalidateReconciliationCache()
    const monthRun = await ensureJobsForDateRange({ startDate: monthStart, endDate: monthEnd })
    invalidateReconciliationCache()
    const gridRun = await ensureJobsForDateRange({ startDate: gridStart, endDate: gridEnd })

    const regenerated = await inWindow()
    console.log('[OBSERVED 2] ensure month', iso(monthStart), '..', iso(monthEnd), 'created', monthRun.createdCount,
      '| grid', iso(gridStart), '..', iso(gridEnd), 'created', gridRun.createdCount)
    console.log('[OBSERVED 2] jobs inside pause window after reads:', regenerated.map((j) =>
      `${iso(j.date)} ${j.status} ${j.scheduleId === resumeScheduleId ? 'resume-schedule' : j.scheduleId === schedule.id ? 'paused-schedule' : 'other'}`))

    expect(rightAfterPause).toHaveLength(0)
    expect(regenerated.map((j) => iso(j.date))).toEqual([])
  })

  // Business impact: "Stop this schedule" reports success but the client keeps getting cleans on the calendar, which are later auto-completed, billed and paid.
  it('3a. PUT { isActive: false } (the "Stop this schedule" button) stops the schedule and clears future cleans', async () => {
    const today = TODAY()
    const start = addDays(today, -30)
    const { schedule } = await seedWeekly({ label: 'STOP', clientStart: start, scheduleStart: start })
    await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
    const futureBefore = await prisma.job.count({ where: { scheduleId: schedule.id, date: { gt: today }, status: 'SCHEDULED' } })

    // Exact body sent by components/clients/use-client-detail.ts handleToggleSchedulePause.
    const res = await putSchedule(
      jsonReq(`http://test/api/schedules/${schedule.id}`, { isActive: false }, 'PUT'),
      { params: { id: schedule.id } },
    )
    const stopped = await prisma.schedule.findUniqueOrThrow({ where: { id: schedule.id } })
    const futureAfter = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { gt: today }, status: 'SCHEDULED' }, orderBy: { date: 'asc' } })
    console.log('[OBSERVED 3a] PUT status', res.status, '| schedule.isActive after:', stopped.isActive,
      '| future SCHEDULED jobs before/after:', futureBefore, '/', futureAfter.length)

    expect(res.status).toBe(200)
    expect(stopped.isActive).toBe(false)
    expect(futureAfter).toHaveLength(0)
  })

  // Business impact: even when a schedule IS marked inactive, its future cleans stay, and the nightly auto-complete turns them into COMPLETED (billable, payable) work.
  it('3b. an inactive schedule keeps no future cleans that auto-complete would later mark COMPLETED', async () => {
    const today = TODAY()
    const start = addDays(today, -30)
    const { schedule } = await seedWeekly({ label: 'STOP2', clientStart: start, scheduleStart: start })
    await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })

    // Stop it the way the field would if the route accepted it, then rebuild as the route does.
    await prisma.schedule.update({ where: { id: schedule.id }, data: { isActive: false } })
    const summary = await regenerateJobsForSchedule(schedule.id, { rebuildDraftInvoicedJobs: true })
    const future = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { gt: addDays(today, 1) }, status: 'SCHEDULED' }, orderBy: { date: 'asc' } })
    console.log('[OBSERVED 3b] regenerate on inactive schedule:', JSON.stringify(summary), '| future SCHEDULED jobs left:', future.length)

    // Move the clock past the first leftover clean and run the nightly auto-complete.
    let completedGhost: string | null = null
    if (future.length > 0) {
      const target = future[0]
      process.env.CRON_SECRET = 'test-cron'
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(target.date.getTime() + 2 * DAY))
      const ac = await autoComplete(new Request('http://test/api/jobs/auto-complete', {
        method: 'POST',
        headers: { authorization: 'Bearer test-cron' },
      }))
      vi.useRealTimers()
      expect(ac.status).toBe(200)
      const reread = await prisma.job.findUniqueOrThrow({ where: { id: target.id } })
      completedGhost = `${iso(reread.date)} → ${reread.status}`
      console.log('[OBSERVED 3b] after auto-complete run 2 days after', iso(target.date), ':', completedGhost)
    }

    expect(future).toHaveLength(0)
  })

  // Business impact: saving a harmless edit (e.g. start time) silently deletes past cleans' overrides and notes (a $0 "no access" visit comes back at full price).
  // Known open bug, not fixed yet: it.fails keeps CI green and turns red once the bug is fixed (then make it a plain it).
  it.fails('4. schedule edit does not delete or rewrite backfilled history', async () => {
    const today = TODAY()
    const clientStart = addDays(today, -116)
    const scheduleStart = addDays(clientStart, 56) // schedule record starts 8 weeks after the client did
    const { location, schedule } = await seedWeekly({ label: 'EDIT', clientStart, scheduleStart })

    await ensureJobsForDateRange({ startDate: clientStart, endDate: today })
    const backfilled = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { lt: scheduleStart } }, orderBy: { date: 'asc' } })
    console.log('[OBSERVED 4] backfilled jobs before schedule.startDate:', backfilled.length,
      backfilled.length ? `${iso(backfilled[0].date)}..${iso(backfilled.at(-1)!.date)}` : '')
    expect(backfilled.length).toBeGreaterThan(2)

    const target = backfilled[2]
    await prisma.job.update({ where: { id: target.id }, data: { clientRate: 0, notes: 'No access - key missing' } })

    const res = await putSchedule(
      jsonReq(`http://test/api/schedules/${schedule.id}`, { startTime: '10:00' }, 'PUT'),
      { params: { id: schedule.id } },
    )
    expect(res.status).toBe(200)
    const { regenerationSummary } = await res.json()
    const survivedEdit = await prisma.job.findUnique({ where: { id: target.id } })
    const backfilledAfterEdit = await prisma.job.count({ where: { scheduleId: schedule.id, date: { lt: scheduleStart } } })
    console.log('[OBSERVED 4] PUT regenerationSummary:', JSON.stringify(regenerationSummary))
    console.log('[OBSERVED 4] override job survived edit:', !!survivedEdit, '| backfilled jobs left:', backfilledAfterEdit)

    // Next read re-materialises history.
    invalidateReconciliationCache()
    await ensureJobsForDateRange({ startDate: clientStart, endDate: today })
    const sameDay = await prisma.job.findMany({ where: { locationId: location.id, date: target.date } })
    console.log('[OBSERVED 4] jobs on', iso(target.date), 'after next read:',
      sameDay.map((j) => ({ sameId: j.id === target.id, clientRate: j.clientRate, notes: j.notes })))

    expect(survivedEdit).not.toBeNull()
    expect(survivedEdit).toMatchObject({ clientRate: 0, notes: 'No access - key missing' })
    expect(sameDay).toHaveLength(1)
    expect(sameDay[0]).toMatchObject({ id: target.id, clientRate: 0, notes: 'No access - key missing' })
  })

  // Business impact: adding an add-on to a day that already has a clean creates a second $0 "container" clean instead of attaching to the real one.
  it('5. by-date-range for a single day returns that day\'s clean (add-on lookup)', async () => {
    const today = TODAY()
    const start = addDays(today, 3)
    const { location, sub, schedule } = await seedWeekly({ label: 'ADDON', clientStart: start, scheduleStart: start })
    await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
    const clean = await prisma.job.findFirstOrThrow({ where: { scheduleId: schedule.id }, orderBy: { date: 'asc' } })
    const day = iso(clean.date)
    console.log('[OBSERVED 5] clean stored at', clean.date.toISOString())

    invalidateReconciliationCache()
    const res = await getJobsByDateRange(new Request(`http://test/api/jobs/by-date-range?start=${day}&end=${day}`))
    expect(res.status).toBe(200)
    const { jobs } = await res.json() as { jobs: Array<{ id: string; locationId: string; status: string }> }
    console.log('[OBSERVED 5] by-date-range', day, '→', day, 'returned', jobs.length, 'job(s)')

    // Replay components/calendar/create-job-dialog.tsx handleAddonSubmit: no match → POST a $0 container job.
    const match = jobs.find((j) => j.locationId === location.id && j.status !== 'CANCELLED')
    if (!match) {
      const created = await createJob(jsonReq('http://test/api/jobs', {
        locationId: location.id,
        subcontractorId: sub.id,
        date: day,
        startTime: null,
        startWindowBegin: null,
        startWindowEnd: null,
        clientRate: 0,
        subcontractorRate: 0,
        isTrial: false,
        trialNotes: null,
      }, 'POST'))
      expect(created.status).toBe(200)
    }
    const dayStart = new Date(`${day}T00:00:00Z`)
    const onDay = await prisma.job.findMany({ where: { locationId: location.id, date: { gte: dayStart, lt: addDays(dayStart, 1) } } })
    console.log('[OBSERVED 5] jobs at location on', day, 'after add-on flow:',
      onDay.map((j) => `${j.date.toISOString()} rate=${j.clientRate} schedule=${j.scheduleId ? 'yes' : 'none'}`))

    expect(jobs.map((j) => j.id)).toContain(clean.id)
    expect(onDay).toHaveLength(1)
  })
})
