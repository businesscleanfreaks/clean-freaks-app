/**
 * Week 3 item 6: the "second look" list before invoicing and paying cleaners.
 * The month's past visits that were skipped, covered, changed by hand or
 * priced differently, up to today; visits that ran as scheduled stay off it.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET } from '@/app/api/second-look/route'

const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-20T17:00:00.000Z'))
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

describe('the second look list', () => {
  it('lists the month\'s changed past visits and nothing else', async () => {
    const maggie = await prisma.subcontractor.create({ data: { name: 'Maggie' } })
    const ana = await prisma.subcontractor.create({ data: { name: 'Ana' } })
    const client = await prisma.client.create({ data: { name: 'Acme', startDate: day(1) } })
    const location = await prisma.location.create({ data: { clientId: client.id, name: 'Main', address: '1 Main St' } })
    const schedule = await prisma.schedule.create({
      data: {
        locationId: location.id, subcontractorId: maggie.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([2]),
        timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 100, defaultSubcontractorRate: 60, startDate: day(1),
      },
    })
    const visit = (d: number, over: Record<string, unknown> = {}) => prisma.job.create({
      data: { locationId: location.id, scheduleId: schedule.id, subcontractorId: maggie.id, date: day(d), clientRate: 100, subcontractorRate: 60, ...over },
    })
    await visit(1)
    await visit(8, { status: 'CANCELLED', cancellationFee: 50 })
    const covered = await visit(15, { subcontractorId: ana.id, overrides: ['cleaner'] })
    await prisma.addOnService.create({ data: { jobId: covered.id, description: 'First clean', clientRate: 0, subcontractorRate: 25 } })
    await visit(22, { clientRate: 140 }) // after today: not yet

    const res = await GET(new Request('http://test/api/second-look?month=2026-09'))
    expect(res.status).toBe(200)
    const { items } = await res.json()
    expect(items.map((i: { date: string; reasons: string[] }) => [i.date, i.reasons])).toEqual([
      ['2026-09-08', ['Skipped (fee $50.00, passed to the cleaner)']],
      ['2026-09-15', ['Covered by Ana instead of Maggie', 'Extra cleaner pay $25.00: First clean']],
    ])
    expect(items[1]).toMatchObject({ clientName: 'Acme', locationName: 'Main', cleanerName: 'Ana' })

    expect((await GET(new Request('http://test/api/second-look?month=2026-13'))).status).toBe(400)
  })
})
