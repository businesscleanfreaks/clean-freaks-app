import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
// The dashboard repairs schedule data on read; that would generate visits into
// the month under test.
vi.mock('@/lib/operational-reconciliation', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ensureOperationalDataForDateRange: vi.fn(async () => undefined) }
})

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as clientOverview } from '@/app/api/dashboard/client-overview/route'
import { GET as clientsData } from '@/app/api/clients/data/route'
import { GET as clientDetail } from '@/app/api/clients/[id]/route'
import { clientListDisplay, deriveClientStatus, wholeMoney } from '@/lib/client-listing'
import { headerFigures, money, monthMoneyFrom } from '@/lib/client-profile'

/**
 * Josh, Oct 23: "The app should not be able to disagree." Everybody Gym read
 * $5,155 on the Dashboard and $5,000 on the Clients list and the profile; Bad
 * Ladder $1,507.50 and $1,452; trials and paused clients showed no month at
 * all on the profile. The three screens now read one figure
 * (lib/month-figures.ts); this holds them to it for the cases that split them.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-10-15T19:00:00.000Z')) // Oct 15, noon in Los Angeles
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

type PayType = 'PER_CLEAN' | 'FLAT_RATE'

async function client(name: string, payType: PayType, opts: { notes?: string } = {}) {
  const sub = await prisma.subcontractor.create({ data: { name: `${name} cleaner` } })
  const c = await prisma.client.create({ data: { name, billingType: payType, cleanerPayType: payType, notes: opts.notes } })
  const location = await prisma.location.create({ data: { clientId: c.id, name, address: '1 Main St' } })
  const schedule = (rate: number, pay: number, over: Record<string, unknown> = {}) =>
    prisma.schedule.create({
      data: {
        locationId: location.id, subcontractorId: sub.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([1]),
        timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: rate, defaultSubcontractorRate: pay,
        clientPayType: payType, subcontractorPayType: payType, startDate: noon('2026-09-01'), ...over,
      },
    })
  const visit = (scheduleId: string | null, ymd: string, clientRate: number, pay: number, over: Record<string, unknown> = {}) =>
    prisma.job.create({
      data: {
        locationId: location.id, subcontractorId: sub.id, scheduleId, date: noon(ymd),
        clientRate, subcontractorRate: pay, status: ymd < '2026-10-15' ? 'COMPLETED' : 'SCHEDULED', ...over,
      },
    })
  return { id: c.id, schedule, visit }
}

/** Each screen's October figure for a client, as the screen shows it. */
async function screens(clientId: string, name: string) {
  const dash = await (await clientOverview(new Request('http://test/dash?year=2026&month=9') as never)).json()
  const dashboard = dash.clients.find((c: { name: string } | null) => c?.name === name)?.periodRevenue ?? null

  const today = new Date()
  const list = await (await clientsData()).json()
  const row = list.find((c: { id: string }) => c.id === clientId)
  const listMoney = clientListDisplay(row.listing.facts, today, row.listing.month).money

  const detail = await (await clientDetail(new Request(`http://test/clients/${clientId}`), { params: { id: clientId } })).json()
  const status = deriveClientStatus(detail.listing.facts, today)
  const profile = headerFigures(status, detail.listing.facts, monthMoneyFrom(detail.listing.month)).value

  return { dashboard, list: listMoney, profile }
}

// Each screen's own formatting: the list in whole dollars, the profile to the cent.
const shown = wholeMoney
const profileShown = money

describe('the Dashboard, the Clients list and the profile show the same month', () => {
  it('a flat client with a monthly add-on', async () => {
    const c = await client('Flat Gym', 'FLAT_RATE')
    const s = await c.schedule(5000, 4300)
    await prisma.addOnService.create({
      data: { scheduleId: s.id, description: 'Consumables', clientRate: 155, subcontractorRate: 0, isRecurring: true, frequency: 'MONTHLY' },
    })
    for (const d of ['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) await c.visit(s.id, d, 5000, 4300)

    const got = await screens(c.id, 'Flat Gym')
    expect(got.dashboard).toBe(5155)
    expect(got.list).toBe(shown(5155))
    expect(got.profile).toBe(profileShown(5155))
  })

  it('a per-clean client: the real month, not an average one', async () => {
    const c = await client('Per Clean Co', 'PER_CLEAN')
    const s = await c.schedule(167.5, 110)
    for (const d of ['2026-10-05', '2026-10-12', '2026-10-19', '2026-10-26']) await c.visit(s.id, d, 167.5, 110)
    await c.visit(s.id, '2026-10-29', 167.5, 110, { status: 'CANCELLED' })
    // An extra on one clean.
    const extra = await c.visit(s.id, '2026-10-21', 167.5, 110)
    await prisma.addOnService.create({ data: { jobId: extra.id, description: 'Windows', clientRate: 149, subcontractorRate: 60 } })

    const got = await screens(c.id, 'Per Clean Co')
    expect(got.dashboard).toBe(5 * 167.5 + 149)
    expect(got.list).toBe(shown(5 * 167.5 + 149))
    expect(got.profile).toBe(profileShown(5 * 167.5 + 149))
  })

  it('a client on a trial', async () => {
    const c = await client('Trial Co', 'FLAT_RATE', { notes: 'TRIAL CLIENT: Oct 2 to Nov 1' })
    const s = await c.schedule(4375, 3000)
    for (const d of ['2026-10-02', '2026-10-09', '2026-10-16']) await c.visit(s.id, d, 4375, 3000, { isTrial: true })

    const got = await screens(c.id, 'Trial Co')
    expect(got.dashboard).toBe(4375)
    expect(got.list).toBe(shown(4375))
    expect(got.profile).toBe(profileShown(4375))
  })

  it('a client paused partway through the month', async () => {
    const c = await client('Paused Co', 'PER_CLEAN')
    const s = await c.schedule(284.5, 237.5, { pauseFrom: noon('2026-10-10') })
    await c.visit(s.id, '2026-10-02', 284.5, 237.5)
    await c.visit(s.id, '2026-10-09', 284.5, 237.5)

    const got = await screens(c.id, 'Paused Co')
    expect(got.dashboard).toBe(569)
    expect(got.list).toBe(shown(569))
    expect(got.profile).toBe(profileShown(569))
  })

  it('a flat price changed going forward mid-month counts once, at the new price', async () => {
    const c = await client('Changed Co', 'FLAT_RATE')
    const old = await c.schedule(2050, 1400, { endDate: noon('2026-10-14'), cadenceAnchor: noon('2026-09-01') })
    const next = await c.schedule(2200, 1500, { startDate: noon('2026-10-15'), cadenceAnchor: noon('2026-09-01') })
    await c.visit(old.id, '2026-10-05', 2050, 1400)
    await c.visit(old.id, '2026-10-12', 2050, 1400)
    await c.visit(next.id, '2026-10-19', 2200, 1500)
    await c.visit(next.id, '2026-10-26', 2200, 1500)

    const got = await screens(c.id, 'Changed Co')
    expect(got.dashboard).toBe(2200)
    expect(got.list).toBe(shown(2200))
    expect(got.profile).toBe(profileShown(2200))
  })

  it('the last three months count a flat month once, not once per clean', async () => {
    // Josh, Oct 27: Dordick read $750,770 "last 90 days" for about three
    // months at $10,385, because each flat visit carries the month's price.
    const c = await client('Flat Months Co', 'FLAT_RATE')
    const s = await c.schedule(5000, 4300, { startDate: noon('2026-07-01') })
    for (const m of ['07', '08', '09']) {
      for (const d of ['06', '13', '20', '27']) await c.visit(s.id, `2026-${m}-${d}`, 5000, 4300)
    }
    await c.visit(s.id, '2026-10-05', 5000, 4300)

    const list = await (await clientsData()).json()
    const row = list.find((x: { id: string }) => x.id === c.id)
    expect(row.listing.facts.lastThreeMonths).toBe(15000)
    const detail = await (await clientDetail(new Request(`http://test/clients/${c.id}`), { params: { id: c.id } })).json()
    expect(detail.listing.facts.lastThreeMonths).toBe(15000)
  })
})
