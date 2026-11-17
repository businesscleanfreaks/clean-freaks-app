import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { GET as getCleaners } from '@/app/api/cleaners/data/route'
import { GET as getProfile } from '@/app/api/cleaners/[id]/profile/route'
import { recalculateSubcontractorBalance } from '@/lib/subcontractor-balance'

/**
 * Found in the Nov 17 test round: from midnight to noon in Los Angeles, a
 * clean dated today was owed on Payables (and in the payment amount) but not
 * on the Cleaners page or the cleaner's profile. Visits are stored at noon of
 * their day, and two screens compared them with the clock time, two with the
 * end of today. On a day with cleans, the screens disagreed every morning.
 *
 * Every screen now counts a visit from the start of its day.
 */

const PERIOD = '2026-11'
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function seed() {
  const sub = await prisma.subcontractor.create({ data: { name: 'Morning Cleaner' } })
  const client = await prisma.client.create({ data: { name: 'Morning Client', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Morning Client', address: '1 Main St, Los Angeles' } })
  for (const ymd of ['2026-11-16', '2026-11-17', '2026-11-18']) {
    await prisma.job.create({
      data: { locationId: location.id, subcontractorId: sub.id, date: noon(ymd), startTime: '09:00', clientRate: 200, subcontractorRate: 110, status: 'SCHEDULED' },
    })
  }
  return { subId: sub.id, clientId: client.id }
}

async function screens(subId: string, clientId: string) {
  const pay = await (await getPayables(new Request(`http://test/api/payables/data?period=${PERIOD}`))).json()
  const payRow = pay.cleaners.find((c: { id: string }) => c.id === subId)
  const payables = (payRow?.accounts ?? [])
    .filter((a: { id: string }) => a.id.startsWith(`${clientId}:`))
    .reduce((s: number, a: { owed: number }) => s + a.owed, 0)

  const cl = await (await getCleaners(new Request(`http://test/api/cleaners/data?period=${PERIOD}`))).json()
  const clRow = cl.cleaners.find((c: { id: string }) => c.id === subId)
  const cleanersPage = (clRow?.accounts ?? []).reduce((s: number, a: { owed: number }) => s + a.owed, 0)
  const cleanersHeader = clRow ? clRow.readyNow + clRow.stillOwed : 0

  const prof = await (await getProfile(new Request(`http://test/api/cleaners/${subId}/profile?period=${PERIOD}`), { params: { id: subId } })).json()
  const balance = await recalculateSubcontractorBalance(subId)

  return { payables, cleanersPage, cleanersHeader, profile: prof.owedNow as number, balance }
}

describe('a clean dated today counts on every pay screen, all day', () => {
  it.each([
    ['1:30 AM in Los Angeles (before the stored noon)', '2026-11-17T09:30:00.000Z'],
    ['3 PM in Los Angeles', '2026-11-17T23:00:00.000Z'],
  ])('at %s: yesterday and today are owed, tomorrow is not, on every screen', async (_label, instant) => {
    vi.setSystemTime(new Date(instant))
    const { subId, clientId } = await seed()
    const s = await screens(subId, clientId)
    expect(s).toEqual({ payables: 220, cleanersPage: 220, cleanersHeader: 220, profile: 220, balance: 220 })
  })

  it('just before midnight the night before, today is still tomorrow', async () => {
    vi.setSystemTime(new Date('2026-11-17T07:59:00.000Z')) // 11:59 PM Nov 16 in Los Angeles
    const { subId, clientId } = await seed()
    const s = await screens(subId, clientId)
    expect(s).toEqual({ payables: 110, cleanersPage: 110, cleanersHeader: 110, profile: 110, balance: 110 })
  })
})
