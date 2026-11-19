/**
 * Josh, Nov 18: "Everybody Gym still comes out as 3 November invoices (LA
 * $5,155, Long Beach $0, Sibling $0). It should be one."
 *
 * A flat-rate client whose other sites are $0 (covered by one site's price)
 * is one invoice, its flat line naming every site as Josh's own invoice does.
 * A client whose sites have prices of their own (Dordick) is still one invoice
 * per site.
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

const TODAY = new Date('2026-09-24T15:00:00.000Z')
const PERIOD = '2026-09'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))
const TUESDAY = day(1).getUTCDay()
const BILLABLE = new Set(['READY', 'NEEDS_ATTENTION'])

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(TODAY)
  await resetDb()
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

interface Candidate {
  candidateId: string
  clientId: string
  clientName: string
  status: string
  total: number
  jobIds: string[]
  lineItems: Array<{ description: string; quantity: number; price: number; sourceType: string; sourceId?: string; jobId?: string }>
}

async function candidates(clientId: string): Promise<Candidate[]> {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  expect(res.status).toBe(200)
  return ((await res.json()) as { candidates: Candidate[] }).candidates.filter(c => c.clientId === clientId)
}

/** The workspace's own way of making an invoice (invoice-send.ts ensureInvoiceId). */
async function invoiceThroughWorkspace(row: Candidate): Promise<string> {
  const res = await createInvoicePOST(
    new Request('http://test/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: row.clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: PERIOD,
        previewOnly: true, showPaymentOptions: true,
        lineItems: row.lineItems.map(li => ({
          description: li.description, amount: li.quantity * li.price, jobId: li.jobId || null,
          addOnServiceId: li.sourceType === 'ADD_ON' ? li.sourceId || null : null, serviceDate: new Date().toISOString(),
        })),
      }),
    }),
  )
  expect(res.status).toBe(200)
  const created = await res.json()
  expect((await finalizePOST(new Request('http://test/finalize', { method: 'POST' }), { params: Promise.resolve({ id: created.id }) })).status).toBe(200)
  return created.id as string
}

/** A flat-rate client with one site per [name, monthly price]. */
async function seedFlatClient(name: string, sites: Array<[string, number]>) {
  const client = await prisma.client.create({
    data: { name, billingType: 'FLAT_RATE', cleanerPayType: 'PER_CLEAN', invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const cleaner = await prisma.subcontractor.create({ data: { name: `${name} Cleaner` } })
  for (const [siteName, price] of sites) {
    const location = await prisma.location.create({ data: { clientId: client.id, name: siteName, address: '1 Main St' } })
    await prisma.schedule.create({
      data: {
        locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([TUESDAY]),
        timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: price, defaultSubcontractorRate: price ? 600 : 0,
        clientPayType: 'FLAT_RATE', subcontractorPayType: 'PER_CLEAN', startDate: day(1),
      },
    })
  }
  return client
}

describe('a flat-rate client whose other sites are $0 (Everybody Gym)', () => {
  it('is one invoice, its flat line naming every site, with every site\'s visits', async () => {
    const client = await seedFlatClient('Everybody Gym (LA+LB) / Sibling LA', [['Everybody Gym LA', 5000], ['Everybody Gym Long Beach', 0], ['Sibling LA', 0]])
    const rows = (await candidates(client.id)).filter(r => BILLABLE.has(r.status))
    expect(rows).toHaveLength(1)
    const [row] = rows
    expect(row.total).toBe(5000)
    expect(row.lineItems.map(l => [l.description, l.price])).toEqual([
      [expect.stringMatching(/^Monthly Cleaning — Everybody Gym LA, Everybody Gym Long Beach, Sibling LA — /), 5000],
    ])
    const visits = await prisma.job.findMany({ where: { location: { clientId: client.id }, date: { gte: day(1), lte: day(30) } }, select: { id: true } })
    expect(row.jobIds.sort()).toEqual(visits.map(v => v.id).sort())
  })

  it('once invoiced, no site comes back as a $0 invoice', async () => {
    const client = await seedFlatClient('Everybody Gym (LA+LB) / Sibling LA', [['Everybody Gym LA', 5000], ['Everybody Gym Long Beach', 0], ['Sibling LA', 0]])
    const [row] = await candidates(client.id)
    const invoiceId = await invoiceThroughWorkspace(row)
    const invoice = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId }, include: { lineItems: true } })
    expect(invoice.totalAmount).toBe(5000)
    expect(invoice.lineItems.filter(l => l.amount === 0)).toEqual([])
    expect((await candidates(client.id)).map(r => r.status)).toEqual(['DRAFT_EXISTS'])
  })
})

describe('a flat-rate client whose sites have prices of their own (Dordick)', () => {
  it('is still one invoice per site', async () => {
    const client = await seedFlatClient('Dordick Law Corporation', [['Beverly Hills', 4785], ['DTLA', 5600]])
    const rows = (await candidates(client.id)).filter(r => BILLABLE.has(r.status))
    expect(rows.map(r => r.total).sort()).toEqual([4785, 5600])
  })
})
