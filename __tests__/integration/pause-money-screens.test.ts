import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
// The dashboard repairs schedule data on read; that would rebuild visits.
vi.mock('@/lib/operational-reconciliation', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ensureOperationalDataForDateRange: vi.fn(async () => undefined) }
})

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { POST as pauseRoute } from '@/app/api/schedules/[id]/pause/route'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { GET as clientOverview } from '@/app/api/dashboard/client-overview/route'
import { GET as clientsData } from '@/app/api/clients/data/route'
import { GET as clientDetail } from '@/app/api/clients/[id]/route'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { GET as getCleaners } from '@/app/api/cleaners/data/route'
import { GET as getCleanerProfile } from '@/app/api/cleaners/[id]/profile/route'
import { POST as postPayment } from '@/app/api/subcontractors/[id]/payments/route'
import { clientListDisplay, deriveClientStatus, wholeMoney } from '@/lib/client-listing'
import { headerFigures, money, monthMoneyFrom } from '@/lib/client-profile'

/**
 * Week 2: breaks on flat-rate clients. Nothing is credited unless chosen, a
 * flat-paid cleaner's month is reduced the same way or by a custom amount,
 * and every screen shows the same numbers: the invoice, the Dashboard, the
 * Clients list, the profile, Payables, the Cleaners page, the cleaner's
 * profile and the payment recorded.
 *
 * $1,000 a month to the client, $600 to the cleaner, every Monday. November
 * 2026 has five Mondays (2, 9, 16, 23, 30); the break, Nov 10 to Nov 25,
 * takes out two (16 and 23).
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const at = (moment: string) => vi.setSystemTime(new Date(moment))
const json = (body: unknown) => new Request('http://test', { method: 'POST', body: JSON.stringify(body) })

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-11-02T20:00:00.000Z') // Mon Nov 2, noon in Los Angeles
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

async function flatClient(name: string) {
  const sub = await prisma.subcontractor.create({ data: { name: `${name} cleaner`, paymentCadence: 'END_OF_MONTH' } })
  const client = await prisma.client.create({ data: { name, billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name, address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: sub.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([1]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 1000, defaultSubcontractorRate: 600,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: noon('2026-09-07'), cadenceAnchor: noon('2026-09-07'),
    },
  })
  await regenerateJobsForSchedule(schedule.id)
  return { sub, client, location, schedule }
}

/** Late on Nov 30: November's cleans before today are done. */
async function endOfNovember(locationId: string) {
  at('2026-11-30T20:00:00.000Z')
  await prisma.job.updateMany({
    where: { locationId, date: { lt: noon('2026-11-30') }, status: 'SCHEDULED' },
    data: { status: 'COMPLETED' },
  })
}

async function invoiceTotal(clientId: string, month: '11' | '12') {
  const last = month === '11' ? '30' : '31'
  const res = await candidatesGET(new Request(`http://test/api/invoices/candidates?start=2026-${month}-01&end=2026-${month}-${last}`))
  const body = await res.json()
  return body.candidates.find((c: { clientId: string }) => c.clientId === clientId)?.total ?? null
}

/** What each screen shows for November. */
async function screens(c: Awaited<ReturnType<typeof flatClient>>) {
  const dash = await (await clientOverview(new Request('http://test/dash?year=2026&month=10') as never)).json()
  const dashRow = dash.clients.find((r: { name: string } | null) => r?.name === c.client.name)

  const today = new Date()
  const list = await (await clientsData()).json()
  const row = list.find((r: { id: string }) => r.id === c.client.id)
  const detail = await (await clientDetail(new Request(`http://test/clients/${c.client.id}`), { params: { id: c.client.id } })).json()
  const status = deriveClientStatus(detail.listing.facts, today)

  const payables = await (await getPayables(new Request('http://test/api/payables/data?period=2026-11'))).json()
  const payRow = payables.cleaners.find((r: { id: string }) => r.id === c.sub.id)
  const cleaners = await (await getCleaners(new Request('http://test/api/cleaners/data?period=2026-11'))).json()
  const cleanerRow = cleaners.cleaners.find((r: { id: string }) => r.id === c.sub.id)
  const profile = await (await getCleanerProfile(new Request(`http://test/api/cleaners/${c.sub.id}/profile?period=2026-11`), { params: { id: c.sub.id } })).json()

  return {
    invoice: await invoiceTotal(c.client.id, '11'),
    dashboard: dashRow?.periodRevenue ?? null,
    list: clientListDisplay(row.listing.facts, today, row.listing.month).money,
    profile: headerFigures(status, detail.listing.facts, monthMoneyFrom(detail.listing.month)).value,
    dashboardCleaner: dashRow?.periodCleanerCost ?? null,
    payables: (payRow?.accounts ?? []).reduce((s: number, a: { owed: number }) => s + a.owed, 0),
    cleanersPage: (cleanerRow?.accounts ?? []).reduce((s: number, a: { owed: number }) => s + a.owed, 0),
    cleanerProfile: profile.owedNow,
  }
}

const everywhere = (client: number, cleaner: number) => ({
  invoice: client, dashboard: client, list: wholeMoney(client), profile: money(client),
  dashboardCleaner: cleaner, payables: cleaner, cleanersPage: cleaner, cleanerProfile: cleaner,
})

async function payMonth(c: Awaited<ReturnType<typeof flatClient>>) {
  const jobs = await prisma.job.findMany({ where: { locationId: c.location.id, date: { gte: noon('2026-11-01'), lte: noon('2026-11-30') } } })
  const send = (extra: object) => postPayment(
    new Request('http://test/pay', { method: 'POST', body: JSON.stringify({ jobIds: jobs.map(j => j.id), datePaid: '2026-11-30', notes: 'Zelle', ...extra }) }),
    { params: { id: c.sub.id } },
  )
  let res = await send({})
  if (res.status === 409) res = await send({ confirmNoInvoice: true })
  expect(res.status).toBe(201)
  return (await prisma.subcontractorPayment.findMany({ where: { subcontractorId: c.sub.id } })).reduce((s, p) => s + p.totalAmount, 0)
}

describe('a break on a flat-rate client, on every screen', () => {
  it('no credit unless chosen: the month bills $1,000 and pays $600', async () => {
    const c = await flatClient('No Credit Gym')
    expect((await pauseRoute(json({ pauseFrom: '2026-11-10', pauseTo: '2026-11-25' }), { params: { id: c.schedule.id } })).status).toBe(200)
    await endOfNovember(c.location.id)
    expect(await screens(c)).toEqual(everywhere(1000, 600))
    expect(await payMonth(c)).toBe(600)
  })

  it('the missed cleans\' share: $400 off the client, the cleaner\'s month the same way ($240 off)', async () => {
    const c = await flatClient('Share Gym')
    await pauseRoute(json({ pauseFrom: '2026-11-10', pauseTo: '2026-11-25', credit: 'share', cleaner: 'same' }), { params: { id: c.schedule.id } })
    await endOfNovember(c.location.id)
    expect(await screens(c)).toEqual(everywhere(600, 360))
    expect(await payMonth(c)).toBe(360)
  })

  it('a custom credit and a custom amount off the cleaner', async () => {
    const c = await flatClient('Custom Gym')
    await pauseRoute(json({ pauseFrom: '2026-11-10', pauseTo: '2026-11-25', credit: 'custom', creditAmount: 150, cleaner: 'custom', cleanerAmount: 50 }), { params: { id: c.schedule.id } })
    await endOfNovember(c.location.id)
    expect(await screens(c)).toEqual(everywhere(850, 550))
    expect(await payMonth(c)).toBe(550)
  })

  it('a custom credit with the cleaner reduced the same way: the same fraction of their month', async () => {
    const c = await flatClient('Fraction Gym')
    await pauseRoute(json({ pauseFrom: '2026-11-10', pauseTo: '2026-11-25', credit: 'custom', creditAmount: 150 }), { params: { id: c.schedule.id } })
    await endOfNovember(c.location.id)
    expect(await screens(c)).toEqual(everywhere(850, 510))
  })
})

describe('an open-ended pause on a flat-rate client', () => {
  it('nothing is billed for the months after it starts', async () => {
    const c = await flatClient('Paused Gym')
    await pauseRoute(json({ pauseFrom: '2026-11-16', indefinite: true }), { params: { id: c.schedule.id } })
    // November: the share after Nov 16 is not billed (3 of 5 cleans).
    await endOfNovember(c.location.id)
    expect(await invoiceTotal(c.client.id, '11')).toBe(400)
    // December: no service, no invoice. It used to bill the full month.
    expect(await invoiceTotal(c.client.id, '12')).toBeNull()
  })
})

describe('a break covering a whole month', () => {
  it('with no credit, the month still bills, and the Dashboard shows it too', async () => {
    const c = await flatClient('Whole Month Gym')
    await pauseRoute(json({ pauseFrom: '2026-12-01', pauseTo: '2026-12-31' }), { params: { id: c.schedule.id } })
    at('2026-12-31T20:00:00.000Z') // still December: a past month's candidates vanish on the 1st (week 3 fix)
    expect(await invoiceTotal(c.client.id, '12')).toBe(1000)
    const dash = await (await clientOverview(new Request('http://test/dash?year=2026&month=11') as never)).json()
    expect(dash.clients.find((r: { name: string } | null) => r?.name === 'Whole Month Gym')?.periodRevenue).toBe(1000)
  })

  it('with the share credited, nothing is billed anywhere', async () => {
    const c = await flatClient('Whole Share Gym')
    await pauseRoute(json({ pauseFrom: '2026-12-01', pauseTo: '2026-12-31', credit: 'share' }), { params: { id: c.schedule.id } })
    at('2026-12-31T20:00:00.000Z') // still December: a past month's candidates vanish on the 1st (week 3 fix)
    expect(await invoiceTotal(c.client.id, '12')).toBe(0)
    const dash = await (await clientOverview(new Request('http://test/dash?year=2026&month=11') as never)).json()
    expect(dash.clients.find((r: { name: string } | null) => r?.name === 'Whole Share Gym')?.periodRevenue ?? 0).toBe(0)
  })
})
