/**
 * Week 3 item 4: extras, add-ons, discounts and credits land on the right
 * invoice. A client whose locations bill at different flat prices gets one
 * invoice per location (Dordick); every extra must land on exactly one of
 * them: supplies, a skip credit, a one-off clean. They used to be dropped
 * from both, because each invoice kept only its own service's visits.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { ensureOperationalDataForDateRange } from '@/lib/operational-reconciliation'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'

const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-30T20:00:00.000Z'))
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

interface Candidate {
  clientId: string
  status: string
  total: number
  jobIds: string[]
  lineItems: Array<{ description: string; price: number; sourceType: string }>
}

async function flatService(clientId: string, name: string, weekday: number, rate: number) {
  const cleaner = await prisma.subcontractor.create({ data: { name: `${name} cleaner` } })
  const location = await prisma.location.create({ data: { clientId, name, address: `${name} St` } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([weekday]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: rate, defaultSubcontractorRate: rate * 0.7,
      clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: day(1),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  return { cleaner, location, schedule }
}

describe('extras on a client billed per location', () => {
  it('land on exactly one of its invoices', async () => {
    const client = await prisma.client.create({
      data: { name: 'Law Co', billingType: 'FLAT_RATE', cleanerPayType: 'FLAT_RATE', invoicingEmail: 'billing@example.test', startDate: day(1) },
    })
    const main = await flatService(client.id, 'Main', 2, 3000)
    const annex = await flatService(client.id, 'Annex', 3, 1000)
    await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })

    // Supplies every month, a skip with a $150 credit at Main, a $80 one-off at Annex.
    await prisma.consumable.create({ data: { kind: 'RECURRING', clientId: client.id, description: 'Supplies', billAmount: 30 } })
    const skipped = await prisma.job.findFirstOrThrow({ where: { scheduleId: main.schedule.id }, orderBy: { date: 'asc' } })
    const skip = await putJob(new Request(`http://test/api/jobs/${skipped.id}`, {
      method: 'PUT', body: JSON.stringify({ status: 'CANCELLED', clientCredit: 150 }),
    }), { params: { id: skipped.id } })
    expect(skip.status).toBe(200)
    const oneOff = await prisma.job.create({
      data: { locationId: annex.location.id, subcontractorId: annex.cleaner.id, date: day(18), clientRate: 80, subcontractorRate: 50 },
    })

    const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
    const rows = ((await res.json()).candidates as Candidate[])
      .filter(c => c.clientId === client.id && (c.status === 'READY' || c.status === 'NEEDS_ATTENTION'))
    expect(rows).toHaveLength(2)

    const lines = rows.flatMap(r => r.lineItems)
    expect(lines.filter(l => l.sourceType === 'CONSUMABLE').map(l => l.price)).toEqual([30])
    expect(lines.filter(l => /skipped/i.test(l.description)).map(l => l.price)).toEqual([-150])
    expect(lines.filter(l => l.price === 80)).toHaveLength(1)
    expect(rows.reduce((sum, r) => sum + r.total, 0)).toBe(3000 + 1000 + 30 - 150 + 80)

    // The one-off is on Annex's invoice, so making that invoice marks it billed.
    const annexRow = rows.find(r => r.lineItems.some(l => l.price === 1000))!
    expect(annexRow.jobIds).toContain(oneOff.id)
    expect(annexRow.lineItems.some(l => l.price === 80)).toBe(true)
    const mainRow = rows.find(r => r.lineItems.some(l => l.price === 3000))!
    expect(mainRow.lineItems.some(l => /skipped/i.test(l.description))).toBe(true)
  })
})
