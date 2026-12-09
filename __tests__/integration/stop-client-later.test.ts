import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('@/lib/cron-auth', () => ({ authorizeCron: () => true }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { PUT as putClient } from '@/app/api/clients/[id]/route'
import { POST as autoComplete } from '@/app/api/jobs/auto-complete/route'
import { hasHappened } from '@/lib/business-time'
import { GET as dashboard } from '@/app/api/dashboard/client-overview/route'
import { GET as candidates } from '@/app/api/invoices/candidates/route'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'

/**
 * Found in the Nov 17 test round: stopping a client from a later date marked
 * them inactive at once, so the Dashboard dropped them for the current month
 * and every month up to the stop (November lost A&B's $2,000 while its
 * November cleans were still going ahead), and the stop month's work before
 * the stop, which the invoice bills, never showed there either.
 *
 * A stop from a later day now leaves the client active until that day; the
 * nightly job marks them inactive once it comes, after marking the last
 * cleans done; and the Dashboard counts any client with work in the month.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const put = (body: unknown) => new Request('http://test', { method: 'PUT', body: JSON.stringify(body) })
const ctx = (id: string) => ({ params: { id } })
const cron = () => new Request('http://test', { method: 'POST' })
const at = (moment: string) => vi.setSystemTime(new Date(moment))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-11-17T20:00:00.000Z') // Tue Nov 17, noon in Los Angeles
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

async function seed() {
  const client = await prisma.client.create({ data: { name: 'Later Stop Co', billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Later Stop Co', address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Later cleaner' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([1, 4]),
      timeType: 'SPECIFIC', startTime: '10:00', defaultClientRate: 1000, defaultSubcontractorRate: 600,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: noon('2026-11-01'), cadenceAnchor: noon('2026-11-01'),
    },
  })
  await regenerateJobsForSchedule(schedule.id)
  return { clientId: client.id }
}

async function month(clientId: string, ym: string) {
  const [y, m] = ym.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const dash = await (await dashboard(new Request(`http://test/d?year=${y}&month=${m - 1}`) as never)).json()
  const row = dash.clients.find((c: { id?: string; name?: string } | null) => c?.name === 'Later Stop Co')
  const cand = await (await candidates(new Request(`http://test/c?start=${ym}-01&end=${ym}-${last}`))).json()
  const invoice = cand.candidates.filter((c: { clientId: string }) => c.clientId === clientId).reduce((s: number, c: { total: number }) => s + c.total, 0)
  return { dashboard: row?.periodRevenue ?? 0, invoice, dashTotal: dash.totals.periodRevenue }
}
const active = async (id: string) => (await prisma.client.findUniqueOrThrow({ where: { id } })).isActive

describe('stopping a client from a later date', () => {
  it('keeps them a client until the stop day, on the Dashboard and the invoice alike', async () => {
    const { clientId } = await seed()
    const res = await putClient(put({ isActive: false, stopFrom: '2026-12-14' }), ctx(clientId))
    expect(res.status).toBe(200)
    expect(await active(clientId)).toBe(true)

    const nov = await month(clientId, '2026-11')
    expect(nov.dashboard).toBe(1000)
    expect(nov.dashboard).toBe(nov.invoice)
    const dec = await month(clientId, '2026-12')
    expect(dec.dashboard).toBeGreaterThan(0)
    expect(dec.dashboard).toBeLessThan(1000)
    expect(dec.dashboard).toBe(dec.invoice)
    expect((await month(clientId, '2027-01')).invoice).toBe(0)
  })

  it('on the stop day the nightly job sets the client inactive; the last cleans count as done; December still counts', async () => {
    const { clientId } = await seed()
    await putClient(put({ isActive: false, stopFrom: '2026-12-14' }), ctx(clientId))
    const decBefore = await month(clientId, '2026-12')

    at('2026-12-14T05:00:00.000Z') // the run on the evening of Dec 13 in Los Angeles
    await autoComplete(cron())
    expect(await active(clientId)).toBe(true)

    at('2026-12-15T05:00:00.000Z') // the evening of Dec 14: the stop day has come
    await autoComplete(cron())
    expect(await active(clientId)).toBe(false)
    const lastClean = await prisma.job.findFirstOrThrow({ where: { location: { clientId }, date: noon('2026-12-10') } })
    expect(hasHappened(lastClean)).toBe(true) // no nightly marking (week 3)

    at('2026-12-15T20:00:00.000Z')
    const decAfter = await month(clientId, '2026-12')
    expect(decAfter.dashboard).toBe(decBefore.dashboard)
    expect(decAfter.dashboard).toBe(decAfter.invoice)
  })

  it('a stop that has not begun is cancelled with Restart client', async () => {
    const { clientId } = await seed()
    await putClient(put({ isActive: false, stopFrom: '2026-12-14' }), ctx(clientId))
    const res = await putClient(put({ isActive: true, restartFrom: '2026-11-17' }), ctx(clientId))
    expect(res.status).toBe(200)
    expect(await active(clientId)).toBe(true)
    const stops = await prisma.schedule.count({ where: { location: { clientId }, pauseKind: 'CLIENT_STOP' } })
    expect(stops).toBe(0)
    expect((await month(clientId, '2026-12')).invoice).toBe(1000)
  })

  it('a stop from today still makes the client inactive at once', async () => {
    const { clientId } = await seed()
    await putClient(put({ isActive: false, stopFrom: '2026-11-17' }), ctx(clientId))
    expect(await active(clientId)).toBe(false)
  })
})
