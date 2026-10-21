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

const october = async () => {
  const res = await clientOverview(new Request('http://test/dash?year=2026&month=9') as never)
  expect(res.status).toBe(200)
  const body = await res.json() as { clients: Array<{ name: string; periodRevenue: number; periodCleanerCost: number } | null> }
  return (name: string) => body.clients.find(c => c?.name === name) ?? null
}

async function client(name: string, payType: 'PER_CLEAN' | 'FLAT_RATE', rate: number | null) {
  const sub = await prisma.subcontractor.create({ data: { name: `${name} cleaner` } })
  const c = await prisma.client.create({ data: { name, billingType: payType, cleanerPayType: payType } })
  const location = await prisma.location.create({ data: { clientId: c.id, name, address: '1 Main St' } })
  const schedule = rate === null ? null : await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: sub.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([1]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: rate, defaultSubcontractorRate: rate / 2,
      clientPayType: payType, subcontractorPayType: payType, startDate: noon('2026-09-01'),
    },
  })
  const visit = (ymd: string, status: 'COMPLETED' | 'SCHEDULED' | 'CANCELLED', clientRate = rate ?? 0, oneOff = false) =>
    prisma.job.create({
      data: {
        locationId: location.id, subcontractorId: sub.id, scheduleId: oneOff ? null : schedule?.id ?? null,
        date: noon(ymd), clientRate, subcontractorRate: clientRate / 2, status,
      },
    })
  return { visit }
}

describe('the dashboard counts the current month from its visits', () => {
  it('leaves out a skipped clean, keeps a moved one, adds a one-off job', async () => {
    const c = await client('Per Clean Co', 'PER_CLEAN', 100)
    await c.visit('2026-10-05', 'COMPLETED')
    await c.visit('2026-10-12', 'CANCELLED') // skipped
    await c.visit('2026-10-21', 'SCHEDULED') // moved off its Monday, still to come
    await c.visit('2026-10-26', 'SCHEDULED')
    await c.visit('2026-10-22', 'SCHEDULED', 50, true) // one-off extra

    const row = (await october())('Per Clean Co')
    expect(row).toMatchObject({ periodRevenue: 350, periodCleanerCost: 175 })
  })

  it('shows a client whose only work is a one-off job', async () => {
    const c = await client('One Job Co', 'PER_CLEAN', null)
    await c.visit('2026-10-11', 'COMPLETED', 625, true)

    expect((await october())('One Job Co')).toMatchObject({ periodRevenue: 625, periodCleanerCost: 312.5 })
  })

  it('bills a flat month in full whatever a skip does', async () => {
    const c = await client('Flat Co', 'FLAT_RATE', 1000)
    await c.visit('2026-10-05', 'COMPLETED')
    await c.visit('2026-10-12', 'CANCELLED')
    await c.visit('2026-10-19', 'SCHEDULED')

    expect((await october())('Flat Co')).toMatchObject({ periodRevenue: 1000, periodCleanerCost: 500 })
  })
})
