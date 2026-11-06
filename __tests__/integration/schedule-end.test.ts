import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('@/lib/cron-auth', () => ({ authorizeCron: () => true }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { PUT as putSchedule } from '@/app/api/schedules/[id]/route'
import { POST as autoComplete } from '@/app/api/jobs/auto-complete/route'

/**
 * Josh's audit #2 and #8 (Oct 27): an end date set in the past left the
 * visits between the end and today, and the nightly job then marked them
 * done (Dordick Beverly Hills had two visits every weekday of October), and it
 * marked visits done for paused and stopped clients too.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-26T19:00:00.000Z')) // Oct 26, noon in Los Angeles
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function seed(label: string, over: Record<string, unknown> = {}) {
  const client = await prisma.client.create({ data: { name: label, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name: label, address: '1 Main St' } })
  const sub = await prisma.subcontractor.create({ data: { name: `${label} cleaner` } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: sub.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([1]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 100, defaultSubcontractorRate: 60,
      clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: noon('2026-09-01'), cadenceAnchor: noon('2026-09-01'), ...over,
    },
  })
  const visit = (ymd: string, data: Record<string, unknown> = {}) =>
    prisma.job.create({
      data: { locationId: location.id, subcontractorId: sub.id, scheduleId: schedule.id, date: noon(ymd), clientRate: 100, subcontractorRate: 60, status: 'SCHEDULED', ...data },
    })
  return { client, location, schedule, visit }
}

const days = async (scheduleId: string) =>
  (await prisma.job.findMany({ where: { scheduleId }, orderBy: { date: 'asc' } })).map(j => j.date.toISOString().slice(0, 10))

describe('an end date in the past', () => {
  it('removes the visits between the end and today', async () => {
    const c = await seed('Ended Co')
    for (const d of ['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) await c.visit(d)

    const res = await putSchedule(new Request('http://test', { method: 'PUT', body: JSON.stringify({ endDate: '2026-10-12' }) }), { params: { id: c.schedule.id } })
    expect(res.status).toBe(200)
    const body = await res.json()

    // Today's visit (Oct 26) goes in the rebuild, which reaches today on; the
    // past one (Oct 19) is what it used to leave behind.
    expect(await days(c.schedule.id)).toEqual(['2026-10-05', '2026-10-12'])
    expect(body.afterEnd).toMatchObject({ removed: 1, kept: [] })
  })

  it('keeps a paid visit, an invoiced one and one moved there by hand, and says so', async () => {
    const c = await seed('Records Co')
    await c.visit('2026-10-05')
    await c.visit('2026-10-12', { subcontractorPaid: true })
    await c.visit('2026-10-13')
    await c.visit('2026-10-21', { overrides: ['date'] })
    const sent = await c.visit('2026-10-19')
    const invoice = await prisma.invoice.create({
      data: { clientId: c.client.id, invoiceNumber: 'INV-T-1', status: 'SENT', totalAmount: 100, dateCreated: noon('2026-10-20') } as never,
    })
    await prisma.invoiceLineItem.create({ data: { invoiceId: invoice.id, jobId: sent.id, description: 'Clean', amount: 100 } as never })
    await c.visit('2026-10-26')

    const res = await putSchedule(new Request('http://test', { method: 'PUT', body: JSON.stringify({ endDate: '2026-10-05' }) }), { params: { id: c.schedule.id } })
    const body = await res.json()

    expect(await days(c.schedule.id)).toEqual(['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-21'])
    expect(body.afterEnd.removed).toBe(1)
    expect(body.afterEnd.kept.map((k: { date: string; reason: string }) => `${k.date} ${k.reason}`).sort())
      .toEqual(['2026-10-12 paid', '2026-10-19 invoiced', '2026-10-21 moved'])
  })
})

describe('the nightly completion', () => {
  it('marks done only visits the schedule still covers, for a client still active', async () => {
    const running = await seed('Running Co')
    const ended = await seed('Ended Co', { endDate: noon('2026-10-11') })
    const paused = await seed('Paused Co', { endDate: noon('2026-10-09'), pauseFrom: noon('2026-10-10'), pauseTo: null })
    const stopped = await seed('Stopped Co')
    await prisma.client.update({ where: { id: stopped.client.id }, data: { isActive: false } })

    const a = await running.visit('2026-10-19')
    const b = await ended.visit('2026-10-05')
    const c = await ended.visit('2026-10-19') // after its end
    const d = await paused.visit('2026-10-19') // inside the pause
    const e = await stopped.visit('2026-10-19') // the client stopped

    const res = await autoComplete(new Request('http://test/api/jobs/auto-complete', { method: 'POST' }))
    expect(res.status).toBe(200)

    const status = async (id: string) => (await prisma.job.findUnique({ where: { id } }))!.status
    expect(await status(a.id)).toBe('COMPLETED')
    expect(await status(b.id)).toBe('COMPLETED')
    expect(await status(c.id)).toBe('SCHEDULED')
    expect(await status(d.id)).toBe('SCHEDULED')
    expect(await status(e.id)).toBe('SCHEDULED')
  })
})
