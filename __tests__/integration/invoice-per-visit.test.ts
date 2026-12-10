/**
 * Week 3 item 9: invoices after each clean, for the clients who need them.
 *
 * A client set to "after each clean" (Client.invoiceFrequency) gets one
 * invoice per visit once the visit has happened, dated that day, as Josh's
 * own Hyena invoices are: the clean and its extras ("Laundry of Towels") on
 * the visit's invoice. A schedule's standing extras are billed on every
 * visit for such a client, not once a month, and the Dashboard counts them
 * the same way.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { POST as createInvoicePOST } from '@/app/api/invoices/route'
import { POST as finalizePOST } from '@/app/api/invoices/[id]/finalize/route'
import { GET as dashboardGET } from '@/app/api/dashboard/client-overview/route'

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const at = (iso: string) => vi.setSystemTime(new Date(iso))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  at('2026-11-20T20:00:00.000Z') // Fri Nov 20, noon in Los Angeles
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

/** Every third Wednesday from Nov 4: Nov 4 and Nov 25. $140 a clean plus $40 towels to the client, $125 to the cleaner. */
async function seed() {
  const client = await prisma.client.create({
    data: {
      name: 'Visit Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', invoiceFrequency: 'AFTER_EACH_CLEAN',
      invoicingEmail: 'billing@example.test', startDate: noon('2026-11-04'),
    },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Visit Co', address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Visit Cleaner' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'EVERY_3_WEEKS', daysOfWeek: JSON.stringify([3]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 140, defaultSubcontractorRate: 125,
      clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: noon('2026-11-04'), cadenceAnchor: noon('2026-11-04'),
    },
  })
  await prisma.addOnService.create({
    data: { scheduleId: schedule.id, description: 'Laundry of Towels', clientRate: 40, subcontractorRate: 0, isRecurring: true },
  })
  return { clientId: client.id }
}

interface Row { candidateId: string; clientId: string; period?: string; total: number; jobIds: string[]; existingInvoiceId?: string; lineItems: Array<{ description: string; quantity: number; price: number; jobId?: string; sourceType: string; sourceId?: string }> }
const november = async (clientId: string): Promise<Row[]> => {
  const res = await candidatesGET(new Request('http://test/c?start=2026-11-01&end=2026-11-30') as never)
  return (await res.json()).candidates.filter((c: Row) => c.clientId === clientId)
}

/** The invoice made the way the workspace makes it, with the candidate's own period. */
async function invoice(row: Row) {
  const created = await createInvoicePOST(new Request('http://test/api/invoices', {
    method: 'POST',
    body: JSON.stringify({
      clientId: row.clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: row.period, previewOnly: true,
      lineItems: row.lineItems.map(li => ({
        description: li.description, amount: li.quantity * li.price, jobId: li.jobId ?? null,
        addOnServiceId: li.sourceType === 'ADD_ON' ? li.sourceId ?? null : null,
      })),
    }),
  }))
  expect(created.status).toBe(200)
  const { id } = await created.json()
  expect((await finalizePOST(new Request('http://test', { method: 'POST' }), { params: Promise.resolve({ id }) })).status).toBe(200)
  return prisma.invoice.findUniqueOrThrow({ where: { id }, include: { lineItems: true } })
}

describe('invoices after each clean', () => {
  it('one invoice per visit once it has happened, the clean and its towels, dated the visit', async () => {
    const { clientId } = await seed()
    const rows = await november(clientId)
    expect(rows).toHaveLength(1) // Nov 25 has not happened yet
    expect(rows[0]).toMatchObject({ period: '2026-11-04', total: 180 })
    expect(rows[0].lineItems.map(li => [li.description.startsWith('Cleaning Services') ? 'clean' : li.description, li.price]))
      .toEqual([['clean', 140], ['Laundry of Towels', 40]])

    const first = await invoice(rows[0])
    expect(first.totalAmount).toBe(180)
    expect(first.billingPeriodStart?.toISOString().slice(0, 10)).toBe('2026-11-04')
    expect(first.billingPeriodEnd?.toISOString().slice(0, 10)).toBe('2026-11-04')
  })

  it("the next visit gets its own invoice: last visit's invoice doesn't cover it", async () => {
    const { clientId } = await seed()
    await invoice((await november(clientId))[0])

    at('2026-11-26T20:00:00.000Z') // the Nov 25 clean has happened
    const rows = await november(clientId)
    const open = rows.filter(r => !r.existingInvoiceId)
    expect(open).toHaveLength(1)
    expect(open[0]).toMatchObject({ period: '2026-11-25', total: 180 })
    const second = await invoice(open[0])
    expect(second.totalAmount).toBe(180)
    expect(await prisma.invoice.count({ where: { clientId, status: { not: 'VOID' } } })).toBe(2)
  })

  it("the due date counts from the invoice's own date, the visit, not the day it was made (item 7)", async () => {
    const { clientId } = await seed()
    await prisma.client.update({ where: { id: clientId }, data: { paymentTerms: 'NET_15' } })
    const first = await invoice((await november(clientId))[0]) // made Nov 20, for Nov 4
    expect(first.dateDue?.toISOString().slice(0, 10)).toBe('2026-11-19')
  })

  it('the Dashboard counts the towels on every visit, as the invoices do', async () => {
    const { clientId } = await seed()
    await november(clientId) // brings the visits up to date, as opening the review does
    const body = await (await dashboardGET(new Request('http://test/d?year=2026&month=10') as never)).json()
    const row = body.clients.find((c: { id: string } | null) => c?.id === clientId)
    expect(row).toMatchObject({ periodRevenue: 360, periodCleanerCost: 250 })
  })
})
