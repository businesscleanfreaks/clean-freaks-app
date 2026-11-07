import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
// Reading a screen must not rebuild visits into the month under test.
vi.mock('@/lib/operational-reconciliation', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ensureOperationalDataForDateRange: vi.fn(async () => undefined) }
})

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { POST as createSchedule } from '@/app/api/schedules/route'
import { GET as calendarData } from '@/app/api/calendar/data/route'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { GET as getCleaners } from '@/app/api/cleaners/data/route'
import { GET as clientOverview } from '@/app/api/dashboard/client-overview/route'

/**
 * Checklist 1, late-night clean: a clean starting 11 PM on Oct 31 counts in
 * October for the calendar, the invoice and the cleaner's pay. And an
 * overnight window (PINOK: 8:30 PM to 8:30 AM) can be saved.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const iso = (d: Date | string) => new Date(d).toISOString().slice(0, 10)
const post = (b: unknown) => new Request('http://test', { method: 'POST', body: JSON.stringify(b) })

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-20T19:00:00.000Z')) // Tue Oct 20, noon in Los Angeles
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

async function saturdayNights(name: string, begin: string, end: string) {
  const sub = await prisma.subcontractor.create({ data: { name: `${name} cleaner` } })
  const client = await prisma.client.create({ data: { name, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name, address: '1 Main St' } })
  const res = await createSchedule(post({
    locationId: location.id, subcontractorId: sub.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([6]),
    timeType: 'WINDOW', startWindowBegin: begin, startWindowEnd: end,
    defaultClientRate: 150, defaultSubcontractorRate: 90, clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN',
    startDate: '2026-10-24',
  }))
  expect(res.status).toBe(201)
  return { sub, client, location, schedule: await res.json() }
}

describe('a clean starting 11 PM on Saturday Oct 31', () => {
  it('counts in October on the calendar, the invoice, the Dashboard, Payables and the Cleaners page', async () => {
    const c = await saturdayNights('Night Owl Gym', '23:00', '02:00')

    const visits = await prisma.job.findMany({ where: { locationId: c.location.id }, orderBy: { date: 'asc' } })
    expect(visits.slice(0, 2).map(v => iso(v.date))).toEqual(['2026-10-24', '2026-10-31'])
    expect(visits[1]).toMatchObject({ startWindowBegin: '23:00', startWindowEnd: '02:00' })

    // The calendar puts it on Oct 31.
    const cal = await (await calendarData()).json()
    const onCalendar = cal.jobs.filter((j: { location: { id: string } }) => j.location.id === c.location.id).map((j: { date: string }) => iso(j.date))
    expect(onCalendar).toContain('2026-10-31')
    expect(onCalendar).not.toContain('2026-11-01')

    // 11:30 PM on Oct 31 in Los Angeles, the clean under way (already Nov 1 in
    // UTC). After the 1st, a past month drops out of the invoice review and
    // Payables: that is the week 3 fix, so the money is read before it.
    vi.setSystemTime(new Date('2026-11-01T06:30:00.000Z'))
    await prisma.job.updateMany({ where: { locationId: c.location.id, date: { lte: noon('2026-10-31') } }, data: { status: 'COMPLETED' } })

    const octInvoice = (await (await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-10-01&end=2026-10-31'))).json())
      .candidates.find((x: { clientId: string }) => x.clientId === c.client.id)
    expect(octInvoice.total).toBe(300) // Oct 24 and Oct 31
    const novInvoice = (await (await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-11-01&end=2026-11-30'))).json())
      .candidates.find((x: { clientId: string }) => x.clientId === c.client.id)
    expect((novInvoice?.lineItems ?? []).some((l: { description: string }) => /Oct 31/.test(l.description))).toBe(false)

    const dash = await (await clientOverview(new Request('http://test/dash?year=2026&month=9') as never)).json()
    const row = dash.clients.find((r: { name: string } | null) => r?.name === 'Night Owl Gym')
    expect(row).toMatchObject({ periodRevenue: 300, periodCleanerCost: 180 })

    const payables = await (await getPayables(new Request('http://test/api/payables/data?period=2026-10'))).json()
    const owedOct = (payables.cleaners.find((r: { id: string }) => r.id === c.sub.id)?.accounts ?? [])
      .filter((a: { id: string }) => a.id.endsWith('2026-10'))
      .reduce((s: number, a: { owed: number }) => s + a.owed, 0)
    expect(owedOct).toBe(180)

    const cleaners = await (await getCleaners(new Request('http://test/api/cleaners/data?period=2026-10'))).json()
    const owedCleaners = (cleaners.cleaners.find((r: { id: string }) => r.id === c.sub.id)?.accounts ?? [])
      .reduce((s: number, a: { owed: number }) => s + a.owed, 0)
    expect(owedCleaners).toBe(180)
  })
})

describe('an overnight window', () => {
  it('PINOK, Wednesday 8:30 PM to Thursday 8:30 AM, saves as it is and its visits stay on Wednesdays', async () => {
    const sub = await prisma.subcontractor.create({ data: { name: 'PINOK cleaner' } })
    const client = await prisma.client.create({ data: { name: 'PINOK Test', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
    const location = await prisma.location.create({ data: { clientId: client.id, name: 'PINOK Test', address: '1 Main St' } })
    const res = await createSchedule(post({
      locationId: location.id, subcontractorId: sub.id, frequency: 'BI_WEEKLY', daysOfWeek: JSON.stringify([3]),
      timeType: 'WINDOW', startWindowBegin: '20:30', startWindowEnd: '08:30',
      defaultClientRate: 249, defaultSubcontractorRate: 100, clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN',
      startDate: '2026-10-28',
    }))
    expect(res.status).toBe(201)
    const visits = await prisma.job.findMany({ where: { locationId: location.id }, orderBy: { date: 'asc' } })
    expect(visits.slice(0, 3).map(v => iso(v.date))).toEqual(['2026-10-28', '2026-11-11', '2026-11-25'])
    expect(visits.every(v => v.date.getUTCDay() === 3 && v.startWindowBegin === '20:30' && v.startWindowEnd === '08:30')).toBe(true)
  })
})
