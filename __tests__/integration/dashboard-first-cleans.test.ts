import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { format } from 'date-fns'
import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as operations } from '@/app/api/dashboard/operations/route'

beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await prisma.$disconnect()
})

const now = new Date()
const MONTH = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 2, 1, 12, 0, 0))
const day = (d: number, monthsBack = 0) =>
  new Date(Date.UTC(MONTH.getUTCFullYear(), MONTH.getUTCMonth() - monthsBack, d, 12, 0, 0))

async function makeLocation(name: string) {
  const client = await prisma.client.create({ data: { name, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  return prisma.location.create({ data: { clientId: client.id, name: `${name} site`, address: '1 Main St' } })
}

const makeSchedule = (locationId: string, subId: string, startDate: Date, endDate: Date | null, rate: number) =>
  prisma.schedule.create({
    data: {
      locationId,
      subcontractorId: subId,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([1]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: rate,
      defaultSubcontractorRate: 65,
      clientPayType: 'PER_CLEAN',
      subcontractorPayType: 'PER_CLEAN',
      startDate,
      endDate,
    },
  })

const visit = (locationId: string, subId: string, scheduleId: string, date: Date) =>
  prisma.job.create({ data: { locationId, subcontractorId: subId, scheduleId, date, clientRate: 100, subcontractorRate: 65 } })

const firstCleans = async () => {
  const res = await operations(
    new Request(`http://test/ops?year=${MONTH.getUTCFullYear()}&month=${MONTH.getUTCMonth()}`) as never,
  )
  expect(res.status).toBe(200)
  const body = await res.json()
  return body.trials as Array<{ clientName: string; kind: string; detail: string }>
}

describe('trials and first cleans on the dashboard', () => {
  it('a change going forward is the same client carrying on, not a first clean', async () => {
    const sub = await prisma.subcontractor.create({ data: { name: 'Maria' } })
    const location = await makeLocation('Carrying On Co')
    const before = await makeSchedule(location.id, sub.id, day(1, 6), day(14), 100)
    const after = await makeSchedule(location.id, sub.id, day(15), null, 120)
    await visit(location.id, sub.id, before.id, day(7))
    await visit(location.id, sub.id, after.id, day(21))

    expect((await firstCleans()).map(t => t.clientName)).not.toContain('Carrying On Co')
  })

  it('a trial names its whole run, into the next month', async () => {
    // The Beehive: "Trial Oct 2" on a trial that runs Oct 2 to Nov 1 (Josh, Oct 23).
    const sub = await prisma.subcontractor.create({ data: { name: 'Maggie' } })
    const location = await makeLocation('Trial Run Co')
    const schedule = await makeSchedule(location.id, sub.id, day(2), null, 100)
    for (const d of [day(2), day(9), day(16)]) {
      await prisma.job.create({ data: { locationId: location.id, subcontractorId: sub.id, scheduleId: schedule.id, date: d, clientRate: 100, subcontractorRate: 65, isTrial: true } })
    }
    const nextMonth = new Date(Date.UTC(MONTH.getUTCFullYear(), MONTH.getUTCMonth() + 1, 1, 12))
    await prisma.job.create({ data: { locationId: location.id, subcontractorId: sub.id, scheduleId: schedule.id, date: nextMonth, clientRate: 100, subcontractorRate: 65, isTrial: true } })

    const row = (await firstCleans()).find(t => t.clientName === 'Trial Run Co')
    expect(row).toMatchObject({ kind: 'TRIAL', detail: `Trial ${format(day(2), 'MMM d')} to ${format(nextMonth, 'MMM d')}` })
  })

  it('a new client is a first clean, with its date', async () => {
    const sub = await prisma.subcontractor.create({ data: { name: 'Maria' } })
    const location = await makeLocation('Brand New Co')
    const schedule = await makeSchedule(location.id, sub.id, day(10), null, 100)
    await visit(location.id, sub.id, schedule.id, day(10))

    const row = (await firstCleans()).find(t => t.clientName === 'Brand New Co')
    expect(row).toMatchObject({ kind: 'FIRST_CLEAN', detail: `First clean ${format(day(10), 'EEEE, MMM d')}` })
  })

  it('lists one-time clients and vendor jobs as one-off cleans, not a recurring client’s extra clean', async () => {
    const sub = await prisma.subcontractor.create({ data: { name: 'Maria' } })
    const vendor = await prisma.vendor.create({ data: { name: 'Carpet Co' } })
    const recurring = await makeLocation('Recurring Co')
    const plan = await makeSchedule(recurring.id, sub.id, day(1, 6), null, 100)
    await visit(recurring.id, sub.id, plan.id, day(7))
    await prisma.job.create({ data: { locationId: recurring.id, subcontractorId: sub.id, date: day(9), clientRate: 195, subcontractorRate: 120 } })
    await prisma.job.create({ data: { locationId: recurring.id, vendorId: vendor.id, date: day(10), clientRate: 495, subcontractorRate: 350 } })
    const oneTime = await makeLocation('One Time Co')
    await prisma.job.create({ data: { locationId: oneTime.id, subcontractorId: sub.id, date: day(11), clientRate: 625, subcontractorRate: 500 } })

    const res = await operations(
      new Request(`http://test/ops?year=${MONTH.getUTCFullYear()}&month=${MONTH.getUTCMonth()}`) as never,
    )
    const body = await res.json() as { oneOffs: Array<{ clientName: string; clientAmount: number }> }
    expect(body.oneOffs.map(o => `${o.clientName} ${o.clientAmount}`).sort()).toEqual(['One Time Co 625', 'Recurring Co 495'])
  })

  it('a client back after a long gap is a first clean again', async () => {
    const sub = await prisma.subcontractor.create({ data: { name: 'Maria' } })
    const location = await makeLocation('Back Again Co')
    await makeSchedule(location.id, sub.id, day(1, 6), day(28, 3), 100)
    const restart = await makeSchedule(location.id, sub.id, day(3), null, 100)
    await visit(location.id, sub.id, restart.id, day(3))

    expect((await firstCleans()).map(t => t.clientName)).toContain('Back Again Co')
  })
})
