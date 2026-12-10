/**
 * Week 3 item 8: month-end invoices prepared early stay correct as things
 * change, or clearly show that they need updating. A draft whose month now
 * comes to a different total is flagged in the invoice review, and sending it
 * asks first (the pre-send check's "Send anyway?").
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
import { POST as createInvoicePOST } from '@/app/api/invoices/route'
import { POST as finalizePOST } from '@/app/api/invoices/[id]/finalize/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { POST as createJobPOST } from '@/app/api/jobs/route'
import { evaluateInvoiceForSend } from '@/lib/invoice-guard'

const PERIOD = '2026-09'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-09-24T17:00:00.000Z'))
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
  total: number
  existingInvoiceId?: string
  jobIds: string[]
  exceptions: Array<{ type: string; message: string }>
  lineItems: Array<{ description: string; quantity: number; price: number; sourceType: string; sourceId?: string; jobId?: string }>
}

async function candidates(clientId: string): Promise<Candidate[]> {
  const res = await candidatesGET(new Request('http://test/api/invoices/candidates?start=2026-09-01&end=2026-09-30') as never)
  expect(res.status).toBe(200)
  return ((await res.json()).candidates as Candidate[]).filter(c => c.clientId === clientId)
}

async function seed(billingType: 'FLAT_RATE' | 'PER_CLEAN') {
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Cleaner' } })
  const client = await prisma.client.create({
    data: { name: `${billingType} Co`, billingType, cleanerPayType: billingType, invoicingEmail: 'billing@example.test', startDate: day(1) },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Main', address: '1 Main St' } })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(1).getUTCDay()]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: billingType === 'FLAT_RATE' ? 3000 : 100,
      defaultSubcontractorRate: billingType === 'FLAT_RATE' ? 2200 : 60,
      clientPayType: billingType, subcontractorPayType: billingType, startDate: day(1),
    },
  })
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })
  const visits = await prisma.job.findMany({ where: { scheduleId: schedule.id, date: { lte: day(30) } }, orderBy: { date: 'asc' } })
  return { cleaner, client, location, visits }
}

/** Prepare the month's invoice early, as the workspace does (preview, then finalize to a draft). */
async function prepareDraft(clientId: string) {
  const [row] = (await candidates(clientId)).filter(c => c.status === 'READY' || c.status === 'NEEDS_ATTENTION')
  const res = await createInvoicePOST(new Request('http://test/api/invoices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clientId, jobIds: row.jobIds, candidateId: row.candidateId, period: PERIOD, previewOnly: true,
      lineItems: row.lineItems.map(li => ({
        description: li.description, amount: li.quantity * li.price, jobId: li.jobId || null,
        addOnServiceId: li.sourceType === 'ADD_ON' ? li.sourceId || null : null, serviceDate: new Date().toISOString(),
      })),
    }),
  }))
  expect(res.status).toBe(200)
  const { id } = await res.json()
  expect((await finalizePOST(new Request('http://test/finalize', { method: 'POST' }), { params: Promise.resolve({ id }) })).status).toBe(200)
  return { id: id as string, candidateId: row.candidateId }
}

const draftRow = async (clientId: string, draftId: string) =>
  (await candidates(clientId)).find(c => c.existingInvoiceId === draftId)!

const outdated = (row: Candidate) => row.exceptions.filter(e => e.type === 'DRAFT_OUTDATED').map(e => e.message)

describe('a month-end invoice prepared early', () => {
  it('is not flagged while the month still matches it', async () => {
    const { client } = await seed('FLAT_RATE')
    const draft = await prepareDraft(client.id)

    expect(outdated(await draftRow(client.id, draft.id))).toEqual([])
    expect((await evaluateInvoiceForSend(draft.id)).matches).toBe(true)
  })

  it('is flagged, and asks before sending, when a skip credit comes after it', async () => {
    const { client, visits } = await seed('FLAT_RATE')
    const draft = await prepareDraft(client.id)
    const res = await putJob(new Request(`http://test/api/jobs/${visits[3].id}`, {
      method: 'PUT', body: JSON.stringify({ status: 'CANCELLED', clientCredit: 150 }),
    }), { params: { id: visits[3].id } })
    expect(res.status).toBe(200)

    const messages = outdated(await draftRow(client.id, draft.id))
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatch(/\$3,000\.00.*\$2,850\.00/)
    const guard = await evaluateInvoiceForSend(draft.id)
    expect(guard.matches).toBe(false)
    expect(guard.findings.map(f => f.code)).toContain('DRAFT_OUTDATED')
  })

  it('is flagged when a one-off clean is added to the month after it', async () => {
    const { client, location } = await seed('PER_CLEAN')
    const draft = await prepareDraft(client.id)
    const res = await createJobPOST(new Request('http://test/api/jobs', {
      method: 'POST',
      body: JSON.stringify({ locationId: location.id, date: '2026-09-17', clientRate: 80, subcontractorRate: 50, startTime: '09:00' }),
    }))
    expect(res.status).toBeLessThan(300)

    expect(outdated(await draftRow(client.id, draft.id))[0]).toMatch(/\$500\.00.*\$580\.00/)
  })

  it('is not flagged because another location of the client is not drafted yet', async () => {
    const { client } = await seed('FLAT_RATE')
    const other = await prisma.location.create({ data: { clientId: client.id, name: 'Annex', address: '2 Main St' } })
    const cleaner = await prisma.subcontractor.create({ data: { name: 'Second' } })
    const schedule = await prisma.schedule.create({
      data: {
        locationId: other.id, subcontractorId: cleaner.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([day(2).getUTCDay()]),
        timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 1000, defaultSubcontractorRate: 700,
        clientPayType: 'FLAT_RATE', subcontractorPayType: 'FLAT_RATE', startDate: day(1),
      },
    })
    await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
    await ensureOperationalDataForDateRange({ startDate: day(1), endDate: day(30), surface: 'calendar', force: true })
    const rows = (await candidates(client.id)).filter(c => c.status === 'READY' || c.status === 'NEEDS_ATTENTION')
    expect(rows).toHaveLength(2)

    const draft = await prepareDraft(client.id)
    const row = await draftRow(client.id, draft.id)
    expect(outdated(row)).toEqual([])
  })

  it('is flagged when a review credit is added after it', async () => {
    const { client } = await seed('FLAT_RATE')
    const draft = await prepareDraft(client.id)
    await prisma.invoiceAdjustment.create({
      data: { candidateId: draft.candidateId, period: PERIOD, clientId: client.id, mode: 'COURTESY', label: 'Courtesy credit', amount: -100, approved: true },
    })

    expect(outdated(await draftRow(client.id, draft.id))[0]).toMatch(/\$3,000\.00.*\$2,900\.00/)
  })
})
