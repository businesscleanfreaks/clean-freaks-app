/**
 * Coverage for invoices made before coverage existed: the flat month an old
 * invoice billed must stop being offered by the invoice workspace once the
 * backfill has run, and nothing else may change.
 *
 * Old invoices are made the way the workspace makes them today, then their
 * coverage rows are removed, which is exactly the state invoices created
 * before 2026-10-09 are in.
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
import { backfillInvoiceCoverage } from '@/lib/invoice-coverage-backfill'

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
  status: string
  jobIds: string[]
  existingInvoiceId?: string
  lineItems: Array<{ description: string; quantity: number; price: number; sourceType: string; sourceId?: string; jobId?: string }>
}

async function candidates(clientId: string): Promise<Candidate[]> {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  expect(res.status).toBe(200)
  return ((await res.json()) as { candidates: Candidate[] }).candidates.filter(c => c.clientId === clientId)
}

/** The workspace's own way of making an invoice (invoice-send.ts ensureInvoiceId). */
async function invoiceThroughWorkspace(clientId: string): Promise<string> {
  const [row] = await candidates(clientId)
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

async function seedFlatClient(name: string, locations: string[]) {
  const client = await prisma.client.create({
    data: { name, billingType: 'FLAT_RATE', cleanerPayType: 'PER_CLEAN', invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const cleaner = await prisma.subcontractor.create({ data: { name: `${name} Cleaner` } })
  for (const locationName of locations) {
    const location = await prisma.location.create({ data: { clientId: client.id, name: locationName, address: '1 Main St' } })
    await prisma.schedule.create({
      data: {
        locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([TUESDAY]),
        timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 1000, defaultSubcontractorRate: 600,
        clientPayType: 'FLAT_RATE', subcontractorPayType: 'PER_CLEAN', startDate: day(1),
      },
    })
  }
  return client
}

/** An invoice as it was before coverage existed. */
const asOldInvoice = (invoiceId: string) => prisma.invoiceCoverage.deleteMany({ where: { invoiceId } })

describe('backfilling coverage for old invoices', () => {
  it('stops offering a flat month an old invoice already billed', async () => {
    const client = await seedFlatClient('A&B Development', ['Hillhurst Building', 'Los Feliz Building'])
    const invoiceId = await invoiceThroughWorkspace(client.id)
    const made = await prisma.invoiceCoverage.findMany({ where: { invoiceId }, select: { scheduleId: true, month: true, kind: true } })
    expect(made).toHaveLength(2)

    await asOldInvoice(invoiceId)
    // The problem: with no coverage, the month the draft bills is offered again.
    expect((await candidates(client.id)).filter(r => BILLABLE.has(r.status)).length).toBeGreaterThan(0)

    const result = await backfillInvoiceCoverage(prisma, { apply: true })
    expect(result.unresolved).toEqual([])
    expect(result.added.map(r => r.place).sort()).toEqual(['Hillhurst Building', 'Los Feliz Building'])

    // The same rows invoice creation makes today, and the month is no longer offered.
    const restored = await prisma.invoiceCoverage.findMany({ where: { invoiceId }, select: { scheduleId: true, month: true, kind: true } })
    const sort = (rows: typeof made) => [...rows].sort((a, b) => a.scheduleId.localeCompare(b.scheduleId))
    expect(sort(restored)).toEqual(sort(made))
    expect((await candidates(client.id)).map(r => r.status)).toEqual(['DRAFT_EXISTS'])
  })

  it('reads the older "Monthly Cleaning - <location> - <period>" lines attached to a clean', async () => {
    const client = await seedFlatClient('1440 23rd Street Condominiums', ['Main'])
    const schedule = await prisma.schedule.findFirstOrThrow({ where: { location: { clientId: client.id } } })
    const job = await prisma.job.create({
      data: { locationId: schedule.locationId, scheduleId: schedule.id, date: day(1), clientRate: 1000, subcontractorRate: 600, status: 'COMPLETED' },
    })
    const invoice = await prisma.invoice.create({
      data: {
        clientId: client.id, invoiceNumber: 'INV-OLD-1', status: 'DRAFT', totalAmount: 1000,
        billingPeriodStart: day(1), billingPeriodEnd: day(30),
        lineItems: { create: [{ jobId: job.id, description: 'Monthly Cleaning - 1440 23rd Street Condominiums - Sep 1 - Sep 30, 2026', amount: 1000 }] },
      },
    })
    const result = await backfillInvoiceCoverage(prisma, { apply: true })
    expect(result.added.map(r => [r.invoiceNumber, r.coverage.month, r.coverage.kind])).toEqual([['INV-OLD-1', '2026-09', 'FLAT_MONTH']])
    expect(await prisma.invoiceCoverage.count({ where: { invoiceId: invoice.id } })).toBe(1)
  })

  it('reports a line it cannot place instead of guessing', async () => {
    const client = await seedFlatClient('Somewhere Co', ['HQ'])
    await prisma.invoice.create({
      data: {
        clientId: client.id, invoiceNumber: 'INV-OLD-2', status: 'SENT', totalAmount: 1000, billingPeriodStart: day(1),
        lineItems: { create: [{ description: 'Monthly Cleaning — Annex — Sep 1 – Sep 30, 2026', amount: 1000 }] },
      },
    })
    const result = await backfillInvoiceCoverage(prisma, { apply: true })
    expect(result.added).toEqual([])
    expect(result.unresolved.map(r => [r.invoiceNumber, r.why])).toEqual([['INV-OLD-2', 'no location named "Annex"']])
  })

  it('saves nothing on a dry run, skips previews, and adds nothing the second time', async () => {
    const client = await seedFlatClient('Flat Co', ['Flat HQ'])
    const invoiceId = await invoiceThroughWorkspace(client.id)
    await asOldInvoice(invoiceId)
    await prisma.invoice.create({
      data: {
        clientId: client.id, invoiceNumber: 'INV-PREVIEW', status: 'VOID', totalAmount: 1000, billingPeriodStart: day(1),
        lineItems: { create: [{ description: 'Monthly Cleaning — Flat HQ — Sep 1 – Sep 30, 2026', amount: 1000 }] },
      },
    })

    const dry = await backfillInvoiceCoverage(prisma, { apply: false })
    expect(dry.added).toHaveLength(1)
    expect(await prisma.invoiceCoverage.count()).toBe(0)

    await backfillInvoiceCoverage(prisma, { apply: true })
    expect(await prisma.invoiceCoverage.count()).toBe(1)
    expect((await backfillInvoiceCoverage(prisma, { apply: true })).added).toEqual([])
    expect(await prisma.invoiceCoverage.count()).toBe(1)
  })
})
