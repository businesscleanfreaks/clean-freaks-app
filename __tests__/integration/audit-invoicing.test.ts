/**
 * Invoicing cross-screen regressions, driven exactly the way the invoice
 * workspace drives them (components/invoices/workspace/invoice-send.ts
 * `ensureInvoiceId`): GET the month's candidates, POST /api/invoices with the
 * candidate's own line items as a preview, then POST .../finalize.
 *
 * The clock is pinned to Thu 24 Sep 2026 so "past clean" / "future clean" and
 * "current month" mean the same thing whenever this runs. Only `Date` is faked;
 * real timers keep Prisma's transaction timeouts working.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))
// lib/allocate-invoice-number.ts imports "./db" relatively; point it at the
// same test client as '@/lib/db'.
vi.mock('../../lib/db', async () => await import('@/lib/db'))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { POST as createInvoicePOST } from '@/app/api/invoices/route'
import { POST as finalizePOST } from '@/app/api/invoices/[id]/finalize/route'
import { POST as markSentPOST } from '@/app/api/invoices/[id]/mark-sent/route'
import { PUT as schedulePUT } from '@/app/api/schedules/[id]/route'
import { POST as addOnPOST } from '@/app/api/add-on-services/route'
import { GET as payablesGET } from '@/app/api/payables/data/route'
import { GET as clientOverviewGET } from '@/app/api/dashboard/client-overview/route'

// ── Clock ────────────────────────────────────────────────────────────────────
const TODAY = new Date('2026-09-24T15:00:00.000Z') // Thursday
const PERIOD = '2026-09'
const MONTH_START = '2026-09-01'
const MONTH_END = '2026-09-30'
const day = (d: number) => new Date(Date.UTC(2026, 8, d, 12, 0, 0))
const TUESDAY = day(1).getUTCDay() // Sep 1, 8, 15, 22, 29
const THURSDAY = day(3).getUTCDay() // Sep 3, 10, 17, 24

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

// ── What the workspace sees and does ─────────────────────────────────────────
interface CandidateLine {
  description: string
  quantity: number
  price: number
  sourceType: string
  sourceId?: string
  jobId?: string
}
interface Candidate {
  candidateId: string
  clientId: string
  clientName: string
  status: 'READY' | 'NEEDS_ATTENTION' | 'DRAFT_EXISTS' | 'SENT' | 'PAID'
  total: number
  lineItems: CandidateLine[]
  jobIds: string[]
  existingInvoiceId?: string
}

const BILLABLE = new Set(['READY', 'NEEDS_ATTENTION'])

async function candidates(clientId: string): Promise<Candidate[]> {
  const res = await candidatesGET(
    new Request(`http://test/api/invoices/candidates?start=${MONTH_START}&end=${MONTH_END}`) as never,
  )
  expect(res.status).toBe(200)
  const body = (await res.json()) as { candidates: Candidate[] }
  return body.candidates.filter((c) => c.clientId === clientId)
}

/** Faithful copy of `ensureInvoiceId` (invoice-send.ts), minus fetch. */
async function ensureInvoiceId(inv: Candidate): Promise<string> {
  if (inv.existingInvoiceId) return inv.existingInvoiceId
  expect(inv.jobIds.length).toBeGreaterThan(0)
  const res = await createInvoicePOST(
    new Request('http://test/api/invoices', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: inv.clientId,
        jobIds: inv.jobIds,
        candidateId: inv.candidateId,
        period: PERIOD,
        previewOnly: true,
        showPaymentOptions: true,
        lineItems: (inv.lineItems || []).map((li) => ({
          description: li.description,
          amount: li.quantity * li.price,
          jobId: li.jobId || null,
          addOnServiceId: li.sourceType === 'ADD_ON' ? li.sourceId || null : null,
          serviceDate: new Date().toISOString(),
        })),
      }),
    }),
  )
  if (res.status === 409) {
    const body = await res.json()
    if (body?.existingInvoice?.id) return body.existingInvoice.id
  }
  expect(res.status).toBe(200)
  const created = await res.json()
  const finalized = await finalizePOST(new Request('http://test/finalize', { method: 'POST' }), {
    params: Promise.resolve({ id: created.id }),
  })
  expect(finalized.status).toBe(200)
  return created.id as string
}

/** Open the month in the workspace and create the (single) client's invoice. */
async function invoiceThroughWorkspace(clientId: string) {
  const rows = await candidates(clientId)
  expect(rows).toHaveLength(1)
  const invoiceId = await ensureInvoiceId(rows[0])
  const invoice = await prisma.invoice.findUniqueOrThrow({
    where: { id: invoiceId },
    include: { lineItems: true },
  })
  expect(invoice.status).toBe('DRAFT')
  return { candidate: rows[0], invoice }
}

// ── Seeds ────────────────────────────────────────────────────────────────────
async function seedClient(name: string, billingType: 'FLAT_RATE' | 'PER_CLEAN') {
  const client = await prisma.client.create({
    data: {
      name,
      billingType,
      cleanerPayType: 'PER_CLEAN',
      invoicingEmail: 'billing@example.test',
      startDate: day(1),
    },
  })
  const cleaner = await prisma.subcontractor.create({ data: { name: `${name} Cleaner` } })
  return { client, cleaner }
}

async function seedWeeklySchedule(opts: {
  clientId: string
  cleanerId: string
  locationName: string
  weekday: number
  clientRate: number
  clientPayType: 'FLAT_RATE' | 'PER_CLEAN'
}) {
  const location = await prisma.location.create({
    data: { clientId: opts.clientId, name: opts.locationName, address: '1 Main St' },
  })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: opts.cleanerId,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([opts.weekday]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: opts.clientRate,
      defaultSubcontractorRate: 60,
      clientPayType: opts.clientPayType,
      subcontractorPayType: 'PER_CLEAN',
      startDate: day(1),
    },
  })
  return { location, schedule }
}

const monthJobs = (where: { scheduleId?: string; clientId?: string }) =>
  prisma.job.findMany({
    where: {
      ...(where.scheduleId ? { scheduleId: where.scheduleId } : {}),
      ...(where.clientId ? { location: { clientId: where.clientId } } : {}),
      date: { gte: day(1), lte: day(30) },
    },
    orderBy: { date: 'asc' },
    select: { id: true, date: true, invoiced: true, scheduleId: true, locationId: true },
  })

// ─────────────────────────────────────────────────────────────────────────────

describe('1 · flat-rate month invoiced through the workspace', () => {
  // Business impact: after invoicing a flat-rate client, the workspace still
  // lists the whole month as "Not sent" and ready to bill again, next to the draft.
  it('is reserved: one DRAFT row, nothing left to bill, and the cleans are marked invoiced', async () => {
    const { client, cleaner } = await seedClient('Flat Co', 'FLAT_RATE')
    await seedWeeklySchedule({
      clientId: client.id, cleanerId: cleaner.id, locationName: 'Flat HQ',
      weekday: TUESDAY, clientRate: 400, clientPayType: 'FLAT_RATE',
    })

    const { candidate, invoice } = await invoiceThroughWorkspace(client.id)
    expect(candidate.total).toBe(400)
    expect(invoice.totalAmount).toBe(400)

    const rows = await candidates(client.id)
    expect(rows.map((r) => r.status)).toEqual(['DRAFT_EXISTS'])
    expect(rows.filter((r) => BILLABLE.has(r.status))).toHaveLength(0)

    const jobs = await monthJobs({ clientId: client.id })
    expect(jobs).toHaveLength(5)
    expect(jobs.map((j) => j.invoiced)).toEqual([true, true, true, true, true])
  })

  // Business impact: even after the flat-rate invoice has gone to the client,
  // the month is still offered for billing as if nothing had been sent.
  it('once marked SENT, shows the month as SENT and offers nothing to bill', async () => {
    const { client, cleaner } = await seedClient('Flat Co', 'FLAT_RATE')
    await seedWeeklySchedule({
      clientId: client.id, cleanerId: cleaner.id, locationName: 'Flat HQ',
      weekday: TUESDAY, clientRate: 400, clientPayType: 'FLAT_RATE',
    })
    const { invoice } = await invoiceThroughWorkspace(client.id)

    const sent = await markSentPOST(
      new Request('http://test/mark-sent', {
        method: 'POST',
        body: JSON.stringify({ confirmMismatch: true }),
      }),
      { params: Promise.resolve({ id: invoice.id }) },
    )
    expect(sent.status).toBe(200)

    const rows = await candidates(client.id)
    expect(rows.map((r) => r.status)).toEqual(['SENT'])
  })
})

describe('2 · editing a schedule while a draft covers the month', () => {
  // Business impact: a harmless schedule edit (start time) deletes the client's
  // draft invoice, and the cleans it covered disappear from billing for good.
  it('keeps every clean from the deleted draft billable (or keeps the draft)', async () => {
    const { client, cleaner } = await seedClient('TwoSite Co', 'PER_CLEAN')
    const a = await seedWeeklySchedule({
      clientId: client.id, cleanerId: cleaner.id, locationName: 'Site A',
      weekday: TUESDAY, clientRate: 100, clientPayType: 'PER_CLEAN',
    })
    await seedWeeklySchedule({
      clientId: client.id, cleanerId: cleaner.id, locationName: 'Site B',
      weekday: THURSDAY, clientRate: 100, clientPayType: 'PER_CLEAN',
    })

    const { candidate, invoice } = await invoiceThroughWorkspace(client.id)
    // Site A: Sep 1, 8, 15, 22, 29 · Site B: Sep 3, 10, 17, 24
    expect(candidate.jobIds).toHaveLength(9)
    expect(invoice.totalAmount).toBe(900)

    const res = await schedulePUT(
      new Request('http://test/api/schedules/x', {
        method: 'PUT',
        body: JSON.stringify({ startTime: '10:00' }),
      }),
      { params: { id: a.schedule.id } },
    )
    expect(res.status).toBe(200)

    const draftSurvives = (await prisma.invoice.count({ where: { id: invoice.id } })) === 1
    const rows = await candidates(client.id)
    const billableTotal = rows.filter((r) => BILLABLE.has(r.status)).reduce((s, r) => s + r.total, 0)
    const onDraftTotal = draftSurvives
      ? (await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })).totalAmount
      : 0

    // All $900 of September work is either still on the draft or billable again.
    expect(billableTotal + onDraftTotal).toBe(900)

    // No clean is flagged "invoiced" without an invoice line behind it.
    const stranded = await prisma.job.count({
      where: {
        location: { clientId: client.id },
        invoiced: true,
        invoiceLineItems: { none: {} },
      },
    })
    expect(stranded).toBe(0)
  })
})

describe('3 · add-on added to a clean that is already on a draft', () => {
  // Business impact: the cleaner is paid for the add-on but the client is never
  // billed for it · the draft does not change and no candidate row offers it.
  it('bills the add-on to the client, as payables pays it to the cleaner', async () => {
    const { client, cleaner } = await seedClient('PerClean Co', 'PER_CLEAN')
    const { schedule } = await seedWeeklySchedule({
      clientId: client.id, cleanerId: cleaner.id, locationName: 'Main',
      weekday: TUESDAY, clientRate: 100, clientPayType: 'PER_CLEAN',
    })
    const { invoice } = await invoiceThroughWorkspace(client.id)
    expect(invoice.totalAmount).toBe(500)

    const cleanerOwed = async () => {
      const res = await payablesGET(new Request(`http://test/api/payables/data?period=${PERIOD}`))
      expect(res.status).toBe(200)
      const body = await res.json()
      return body.cleaners.find((c: { id: string }) => c.id === cleaner.id)?.total ?? 0
    }
    const owedBefore = await cleanerOwed()

    const target = (await monthJobs({ scheduleId: schedule.id })).find(
      (j) => j.date.getTime() === day(15).getTime(),
    )!
    const res = await addOnPOST(
      new Request('http://test/api/add-on-services', {
        method: 'POST',
        body: JSON.stringify({
          jobId: target.id,
          description: 'Fridge clean',
          clientRate: 50,
          subcontractorRate: 30,
        }),
      }),
    )
    expect(res.status).toBe(200)

    // Cleaner side: the $30 is owed.
    expect((await cleanerOwed()) - owedBefore).toBe(30)

    // Client side: the $50 is on the draft, or offered on a candidate row.
    const draftAfter = await prisma.invoice.findUniqueOrThrow({ where: { id: invoice.id } })
    const rows = await candidates(client.id)
    const billableAddOn = rows
      .filter((r) => BILLABLE.has(r.status))
      .flatMap((r) => r.lineItems)
      .filter((li) => li.sourceType === 'ADD_ON')
      .reduce((s, li) => s + li.price, 0)
    expect(draftAfter.totalAmount - 500 + billableAddOn).toBe(50)
  })
})

describe('4 · recurring add-on on a per-clean schedule', () => {
  // Business impact: the dashboard counts a monthly add-on as revenue, but the
  // invoice for that month never charges the client for it.
  it('is billed on the month\'s invoice, matching the dashboard\'s revenue', async () => {
    const { client, cleaner } = await seedClient('Recurring Co', 'PER_CLEAN')
    const { schedule } = await seedWeeklySchedule({
      clientId: client.id, cleanerId: cleaner.id, locationName: 'Main',
      weekday: TUESDAY, clientRate: 100, clientPayType: 'PER_CLEAN',
    })
    const res = await addOnPOST(
      new Request('http://test/api/add-on-services', {
        method: 'POST',
        body: JSON.stringify({
          scheduleId: schedule.id,
          isRecurring: true,
          frequency: 'MONTHLY',
          description: 'Window wash',
          clientRate: 40,
          subcontractorRate: 20,
        }),
      }),
    )
    expect(res.status).toBe(200)

    const overview = await clientOverviewGET(
      new Request('http://test/api/dashboard/client-overview?year=2026&month=8') as never,
    )
    expect(overview.status).toBe(200)
    const dashboardRow = (await overview.json()).clients.find(
      (c: { id: string }) => c.id === client.id,
    )
    // Dashboard: 5 cleans x $100 + $40 monthly add-on.
    expect(dashboardRow.periodRevenue).toBe(540)

    const rows = await candidates(client.id)
    expect(rows).toHaveLength(1)
    const recurringBilled = rows[0].lineItems
      .filter((li) => li.description.includes('Window wash'))
      .reduce((s, li) => s + li.price, 0)
    expect(recurringBilled).toBeGreaterThan(0)
    expect(rows[0].total).toBe(dashboardRow.periodRevenue)
  })
})
