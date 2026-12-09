/**
 * The billing start date: the day the app took over billing and pay.
 *
 * It was always the 1st of the current month, so from the 1st, last month's
 * unpaid cleaner pay vanished from To-do and the payment was refused ("No
 * valid unpaid jobs"), though cleaners on "pay by the 3rd" are paid exactly
 * then; last month's invoices could not be made either (Dec 9). It is now a
 * fixed date in the business settings: practice Dec 1, 2026; live set at
 * go-live. Unset, it keeps the old rolling 1st of the month.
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
import { POST as payPOST } from '@/app/api/subcontractors/[id]/payments/route'
import { GET as candidatesGET } from '@/app/api/invoices/candidates/route'
import { GET as cleanersGET } from '@/app/api/cleaners/data/route'

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

const setStart = (ymd: string | null) => prisma.businessSettings.upsert({
  where: { id: 'singleton' },
  create: { id: 'singleton', billingStartDate: ymd ? new Date(`${ymd}T00:00:00.000Z`) : null },
  update: { billingStartDate: ymd ? new Date(`${ymd}T00:00:00.000Z`) : null },
})

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-02T20:00:00.000Z')) // Wed Dec 2, noon in Los Angeles
})
afterEach(async () => {
  vi.useRealTimers()
  await setStart(null)
})
afterAll(async () => {
  await prisma.$disconnect()
})

/** A per-clean client with one clean done on Nov 20 and not yet paid to the cleaner. */
async function novemberClean() {
  const client = await prisma.client.create({
    data: { name: 'Nov Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN', invoicingEmail: 'billing@example.test', startDate: noon('2026-11-02') },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'Nov Co', address: '1 Main St' } })
  const cleaner = await prisma.subcontractor.create({ data: { name: 'Nov Cleaner', paymentCadence: 'IMMEDIATE' } })
  const job = await prisma.job.create({
    data: { locationId: location.id, subcontractorId: cleaner.id, date: noon('2026-11-20'), status: 'COMPLETED', clientRate: 200, subcontractorRate: 120 },
  })
  return { clientId: client.id, cleanerId: cleaner.id, jobId: job.id }
}

const todoTotal = async (cleanerId: string) => {
  const body = await (await payablesGET(new Request('http://test/p'))).json()
  return body.cleaners.find((c: { id: string }) => c.id === cleanerId)?.total ?? 0
}
// "Pay anyway": the cleaner's own invoice is a separate check (lib/cleaner-invoice-gate.ts).
const pay = (cleanerId: string, jobId: string) => payPOST(
  new Request('http://test', { method: 'POST', body: JSON.stringify({ jobIds: [jobId], datePaid: '2026-12-02', confirmNoInvoice: true }) }),
  { params: { id: cleanerId } },
)
const cleanersPageNovember = async (cleanerId: string) => {
  const body = await (await cleanersGET(new Request('http://test/c?period=2026-11'))).json()
  return body.cleaners.find((c: { id: string }) => c.id === cleanerId)
}
const novemberCandidate = async (clientId: string) => {
  const body = await (await candidatesGET(new Request('http://test/c?start=2026-11-01&end=2026-11-30'))).json()
  return body.candidates.find((c: { clientId: string }) => c.clientId === clientId)
}

describe('last month stays payable and billable after the 1st', () => {
  it('with the app taking over on Nov 1, November work is on To-do, can be paid, and can be invoiced on Dec 2', async () => {
    await setStart('2026-11-01')
    const { clientId, cleanerId, jobId } = await novemberClean()
    expect(await todoTotal(cleanerId)).toBe(120)
    expect(await cleanersPageNovember(cleanerId)).toMatchObject({ stillOwed: 120, unpaidJobs: 1 })
    expect((await novemberCandidate(clientId))?.total).toBe(200)
    const paid = await pay(cleanerId, jobId)
    const paidBody = await paid.json()
    expect(paid.status, JSON.stringify(paidBody)).toBe(201)
    expect(await todoTotal(cleanerId)).toBe(0)
  })

  it('work from before the app took over is never offered', async () => {
    await setStart('2026-12-01')
    const { clientId, cleanerId, jobId } = await novemberClean()
    expect(await todoTotal(cleanerId)).toBe(0)
    // Not listed at all: it showed $0 owed beside "1 unpaid" and "overdue" (Dec 9, practice).
    expect(await cleanersPageNovember(cleanerId)).toBeUndefined()
    expect(await novemberCandidate(clientId)).toBeUndefined()
    expect((await pay(cleanerId, jobId)).status).toBe(400)
  })
})
