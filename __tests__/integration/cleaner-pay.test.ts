/**
 * One calculation for cleaner pay (lib/cleaner-pay.ts), Josh, Dec 9.
 *
 * To-do, the Cleaners page, the cleaner's page, the cleaner-invoice check and
 * the payment each worked out what a cleaner is owed their own way. Here
 * every one of them must say the same amount, and it must be what the
 * payment records.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as payablesGET } from '@/app/api/payables/data/route'
import { GET as cleanersGET } from '@/app/api/cleaners/data/route'
import { GET as profileGET } from '@/app/api/cleaners/[id]/profile/route'
import { POST as payPOST } from '@/app/api/subcontractors/[id]/payments/route'
import { computeOwedForCleanerPeriod } from '@/lib/cleaner-invoice'

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-20T20:00:00.000Z')) // Fri Nov 20, noon in Los Angeles
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

async function place(name: string) {
  const client = await prisma.client.create({
    data: { name, billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE', startDate: noon('2026-11-02') },
  })
  return prisma.location.create({ data: { clientId: client.id, name, address: '1 Main St' } })
}

/** Every pay screen's figure for this cleaner in November, and what a payment of it records. */
async function everyScreen(cleanerId: string) {
  // To-do first: it brings the visits up to date, as opening it does.
  const todo = (await (await payablesGET(new Request('http://test/p'))).json())
    .cleaners.find((c: { id: string }) => c.id === cleanerId)
  const page = (await (await cleanersGET(new Request('http://test/c?period=2026-11'))).json())
    .cleaners.find((c: { id: string }) => c.id === cleanerId)
  const profile = await (await profileGET(new Request('http://test/x?period=2026-11'), { params: { id: cleanerId } })).json()
  const invoiceCheck = await computeOwedForCleanerPeriod(prisma, cleanerId, '2026-11')

  const visits = await prisma.job.findMany({ where: { subcontractorId: cleanerId, subcontractorPaid: false }, select: { id: true } })
  const paid = await payPOST(new Request('http://test', {
    method: 'POST',
    body: JSON.stringify({ jobIds: visits.map(v => v.id), datePaid: '2026-11-20', confirmNoInvoice: true }),
  }), { params: { id: cleanerId } })
  expect(paid.status).toBe(201)
  const recorded = (await prisma.subcontractorPayment.findFirstOrThrow({ where: { subcontractorId: cleanerId } })).totalAmount

  const sum = (xs: Array<{ owed: number }>) => xs.reduce((s, x) => s + x.owed, 0)
  return {
    todo: todo.total,
    cleanersPage: sum(page.accounts),
    cleanerPage: profile.owedNow,
    invoiceCheck,
    recorded,
  }
}

describe('every pay screen says what the payment records', () => {
  it('two flat services at one location are two months of pay, not one averaged month', async () => {
    const location = await place('Two Service Co')
    const cleaner = await prisma.subcontractor.create({ data: { name: 'Two Service Cleaner', paymentCadence: 'IMMEDIATE' } })
    // A Monday office clean at $1,000 a month and a separate Wednesday clean at $600.
    for (const [day, rate] of [[1, 1000], [3, 600]]) {
      await prisma.schedule.create({
        data: {
          locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day]),
          timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: rate * 2, defaultSubcontractorRate: rate,
          clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: noon('2026-11-02'), cadenceAnchor: noon('2026-11-02'),
        },
      })
    }
    // The Cleaners page averaged the six cleans' rates into one $800 month.
    expect(await everyScreen(cleaner.id)).toEqual({ todo: 1600, cleanersPage: 1600, cleanerPage: 1600, invoiceCheck: 1600, recorded: 1600 })
  })

  it("a cancelled clean's gas fee is owed on every screen, the invoice check included", async () => {
    const location = await place('Fee Co')
    const cleaner = await prisma.subcontractor.create({ data: { name: 'Fee Cleaner', paymentCadence: 'IMMEDIATE' } })
    await prisma.job.create({ data: { locationId: location.id, subcontractorId: cleaner.id, date: noon('2026-11-10'), status: 'CANCELLED', cancellationFee: 40, clientRate: 150, subcontractorRate: 100 } })
    await prisma.job.create({ data: { locationId: location.id, subcontractorId: cleaner.id, date: noon('2026-11-12'), status: 'COMPLETED', clientRate: 150, subcontractorRate: 100 } })
    // The invoice check left the $40 out, so a correct cleaner invoice read as a mismatch.
    expect(await everyScreen(cleaner.id)).toEqual({ todo: 140, cleanersPage: 140, cleanerPage: 140, invoiceCheck: 140, recorded: 140 })
  })
})
