/**
 * The guards from the reliability audit (phase 1, item 6), through the real
 * routes and a real database:
 *
 *   - a sent or paid invoice cannot be deleted; it stays on record;
 *   - an unsent preview (VOID) or draft cannot be marked paid, including by
 *     Payables' "Mark client paid";
 *   - cancelling or restoring a clean respects the same lock as moving it: not
 *     on a sent or paid invoice, not once the cleaner is paid, one at a time or
 *     in a batch;
 *   - the February one-off data fixes can no longer be re-run.
 */
import { existsSync } from 'node:fs'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { DELETE as deleteInvoice, PUT as putInvoice } from '@/app/api/invoices/[id]/route'
import { POST as resetInvoice } from '@/app/api/invoices/[id]/reset/route'
import { POST as markPaid } from '@/app/api/invoices/[id]/mark-paid/route'
import { PUT as updateJob } from '@/app/api/jobs/[id]/route'
import { PUT as bulkUpdate } from '@/app/api/jobs/bulk-update/route'
import { GET as getPayables } from '@/app/api/payables/data/route'

beforeEach(async () => {
  await resetDb()
})
afterAll(async () => {
  await prisma.$disconnect()
})

const DAY = 86_400_000
const noon = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0))
/** Two days ago, or the 1st if that would leave this month: Payables reads a month at a time. */
const pastDay = () => {
  const today = noon(new Date())
  const back = new Date(today.getTime() - 2 * DAY)
  return back.getUTCMonth() === today.getUTCMonth() ? back : today
}

const json = (url: string, method: string, body?: unknown) =>
  new Request(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
const ctx = (id: string) => ({ params: { id } })

let seq = 0
async function seed(opts: { cadence?: string } = {}) {
  const cleaner = await prisma.subcontractor.create({
    data: { name: 'Maria', ...(opts.cadence ? { paymentCadence: opts.cadence } : {}) },
  })
  const client = await prisma.client.create({
    data: { name: 'Guard Co', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' },
  })
  const location = await prisma.location.create({ data: { clientId: client.id, name: 'HQ', address: '1 Main St' } })
  // One clean a week back from pastDay(), so each has its own date and the
  // first is in the month Payables reads.
  let week = 0
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: cleaner.id,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([pastDay().getUTCDay()]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: 100,
      defaultSubcontractorRate: 65,
      clientPayType: 'PER_CLEAN',
      subcontractorPayType: 'PER_CLEAN',
      startDate: new Date(pastDay().getTime() - 60 * DAY),
    },
  })
  const job = (over: Record<string, unknown> = {}) =>
    prisma.job.create({
      data: {
        locationId: location.id,
        subcontractorId: cleaner.id,
        scheduleId: schedule.id,
        date: new Date(pastDay().getTime() - week++ * 7 * DAY),
        startTime: '09:00',
        clientRate: 100,
        subcontractorRate: 65,
        status: 'COMPLETED',
        ...over,
      },
    })
  const invoice = async (status: string, jobIds: string[] = []) => {
    const inv = await prisma.invoice.create({
      data: {
        clientId: client.id,
        invoiceNumber: `INV-G-${Date.now()}-${seq++}`,
        status,
        totalAmount: 100 * jobIds.length,
        ...(status === 'SENT' || status === 'PAID' || status === 'OVERDUE' ? { dateSent: new Date() } : {}),
      },
    })
    for (const jobId of jobIds) {
      await prisma.invoiceLineItem.create({ data: { invoiceId: inv.id, jobId, description: 'Cleaning', amount: 100 } })
      await prisma.job.update({ where: { id: jobId }, data: { invoiced: true } })
    }
    return inv
  }
  return { cleaner, client, location, schedule, job, invoice }
}

describe('a sent invoice stays on record', () => {
  it.each(['SENT', 'PAID', 'OVERDUE'])('refuses to delete a %s invoice and leaves its cleans billed', async status => {
    const { job, invoice } = await seed()
    const clean = await job()
    const inv = await invoice(status, [clean.id])

    const res = await deleteInvoice(json(`http://test/api/invoices/${inv.id}`, 'DELETE'), ctx(inv.id))
    expect(res.status).toBe(409)
    expect((await res.json()).error).toContain('stays on record')
    expect(await prisma.invoice.findUnique({ where: { id: inv.id } })).not.toBeNull()
    expect(await prisma.invoiceLineItem.count({ where: { invoiceId: inv.id } })).toBe(1)
    expect((await prisma.job.findUnique({ where: { id: clean.id } }))!.invoiced).toBe(true)
  })

  it('still deletes a draft and puts its cleans back up for billing', async () => {
    const { job, invoice } = await seed()
    const clean = await job()
    const inv = await invoice('DRAFT', [clean.id])

    const res = await deleteInvoice(json(`http://test/api/invoices/${inv.id}`, 'DELETE'), ctx(inv.id))
    expect(res.status).toBe(200)
    expect(await prisma.invoice.findUnique({ where: { id: inv.id } })).toBeNull()
    expect((await prisma.job.findUnique({ where: { id: clean.id } }))!.invoiced).toBe(false)
  })

  it('refuses the full reset on an overdue invoice, as it did on a sent one', async () => {
    const { job, invoice } = await seed()
    const inv = await invoice('OVERDUE', [(await job()).id])
    const res = await resetInvoice(json(`http://test/api/invoices/${inv.id}/reset`, 'POST', { type: 'full' }), ctx(inv.id))
    expect(res.status).toBe(409)
    expect(await prisma.invoice.findUnique({ where: { id: inv.id } })).not.toBeNull()
  })

  it('does not "undo the payment" on an invoice that was never paid', async () => {
    const { invoice } = await seed()
    const inv = await invoice('VOID')
    const res = await resetInvoice(json(`http://test/api/invoices/${inv.id}/reset`, 'POST', { type: 'status' }), ctx(inv.id))
    expect(res.status).toBe(409)
    expect((await prisma.invoice.findUnique({ where: { id: inv.id } }))!.status).toBe('VOID')
  })
})

describe('only a sent invoice can be marked paid', () => {
  const pay = (id: string, body: Record<string, unknown> = {}) =>
    markPaid(json(`http://test/api/invoices/${id}/mark-paid`, 'POST', { paymentMethod: 'MANUAL', ...body }), ctx(id))

  it('refuses a preview and a draft, and leaves them as they were', async () => {
    const { invoice } = await seed()
    const preview = await invoice('VOID')
    const draft = await invoice('DRAFT')

    for (const inv of [preview, draft]) {
      const res = await pay(inv.id)
      expect(res.status).toBe(409)
      expect((await res.json()).code).toBe('INVOICE_NOT_PAYABLE')
      const after = await prisma.invoice.findUnique({ where: { id: inv.id } })
      expect(after).toMatchObject({ status: inv.status, datePaid: null })
    }
  })

  it('marks a sent invoice paid', async () => {
    const { invoice } = await seed()
    const inv = await invoice('SENT')
    expect((await pay(inv.id)).status).toBe(200)
    expect((await prisma.invoice.findUnique({ where: { id: inv.id } }))!.status).toBe('PAID')
  })

  it('records a new invoice as already paid when it says so', async () => {
    const { invoice } = await seed()
    const inv = await invoice('DRAFT')
    expect((await pay(inv.id, { recordingSettled: true })).status).toBe(200)
    expect((await prisma.invoice.findUnique({ where: { id: inv.id } }))!.status).toBe('PAID')
    // Never a preview, whatever the caller says.
    const preview = await invoice('VOID')
    expect((await pay(preview.id, { recordingSettled: true })).status).toBe(409)
  })

  it('refuses the same thing through the plain status update', async () => {
    const { invoice } = await seed()
    const draft = await invoice('DRAFT')
    const res = await putInvoice(json(`http://test/api/invoices/${draft.id}`, 'PUT', { status: 'PAID' }), ctx(draft.id))
    expect(res.status).toBe(409)
    expect((await prisma.invoice.findUnique({ where: { id: draft.id } }))!.status).toBe('DRAFT')
  })

  it('offers only the sent invoice to "Mark client paid" on Payables', async () => {
    const { cleaner, client, job, invoice } = await seed({ cadence: 'AFTER_CLIENT_PAYS' })
    const clean = await job()
    const sent = await invoice('SENT', [clean.id])
    await invoice('VOID', [clean.id])
    await invoice('DRAFT', [clean.id])

    const period = clean.date.toISOString().slice(0, 7)
    const res = await getPayables(new Request(`http://test/api/payables/data?period=${period}`))
    expect(res.status).toBe(200)
    const body = await res.json() as { cleaners: Array<{ id: string; accounts: Array<{ id: string; clientInvoiceIds: string[]; canMarkClientPaid: boolean }> }> }
    const account = body.cleaners.find(c => c.id === cleaner.id)!.accounts.find(a => a.id.startsWith(`${client.id}:`))!
    expect(account.clientInvoiceIds).toEqual([sent.id])
    expect(account.canMarkClientPaid).toBe(true)
  })
})

describe('cancelling and restoring respect the lock', () => {
  const put = (id: string, body: Record<string, unknown>) =>
    updateJob(json(`http://test/api/jobs/${id}`, 'PUT', body), ctx(id))

  it('refuses to cancel a clean on a sent invoice, or one the cleaner was paid for', async () => {
    const { job, invoice } = await seed()
    const onSent = await job({ status: 'SCHEDULED' })
    await invoice('SENT', [onSent.id])
    const paid = await job({ status: 'SCHEDULED', subcontractorPaid: true })

    for (const clean of [onSent, paid]) {
      const res = await put(clean.id, { status: 'CANCELLED', cancellationFee: 50 })
      expect(res.status).toBe(400)
      expect((await res.json()).error).toContain('cancel or restore')
      expect(await prisma.job.findUnique({ where: { id: clean.id } })).toMatchObject({ status: 'SCHEDULED', cancellationFee: null })
    }
  })

  it('refuses to restore a cancelled clean whose fee was billed', async () => {
    const { job, invoice } = await seed()
    const cancelled = await job({ status: 'CANCELLED', clientRate: 0, subcontractorRate: 0, cancellationFee: 50 })
    await invoice('PAID', [cancelled.id])

    for (const status of ['SCHEDULED', 'COMPLETED']) {
      expect((await put(cancelled.id, { status })).status).toBe(400)
    }
    expect((await put(cancelled.id, { cancellationFee: 0 })).status).toBe(400)
    expect(await prisma.job.findUnique({ where: { id: cancelled.id } })).toMatchObject({ status: 'CANCELLED', cancellationFee: 50 })
  })

  it('still lets a clean on a sent invoice be marked completed, and a note be edited', async () => {
    const { job, invoice } = await seed()
    const clean = await job({ status: 'SCHEDULED', cancellationFee: null })
    await invoice('SENT', [clean.id])
    expect((await put(clean.id, { status: 'COMPLETED', notes: 'Done', cancellationFee: null })).status).toBe(200)
    expect(await prisma.job.findUnique({ where: { id: clean.id } })).toMatchObject({ status: 'COMPLETED', notes: 'Done' })
  })

  it('cancels a batch around the locked clean and says why it was left', async () => {
    const { job, invoice } = await seed()
    const locked = await job({ status: 'SCHEDULED' })
    await invoice('SENT', [locked.id])
    const free = await job({ status: 'SCHEDULED' })

    const res = await bulkUpdate(json('http://test/api/jobs/bulk-update', 'PUT', { jobIds: [locked.id, free.id], status: 'CANCELLED' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.updated).toBe(1)
    expect(body.blocked).toEqual([expect.objectContaining({ id: locked.id })])
    expect((await prisma.job.findUnique({ where: { id: locked.id } }))!.status).toBe('SCHEDULED')
    expect((await prisma.job.findUnique({ where: { id: free.id } }))!.status).toBe('CANCELLED')
  })

  it('restores a batch with its rates back and its fee gone, as one restore does', async () => {
    const { job } = await seed()
    const skipped = await job({ status: 'CANCELLED', clientRate: 0, subcontractorRate: 0, cancellationFee: 40 })

    const res = await bulkUpdate(json('http://test/api/jobs/bulk-update', 'PUT', { jobIds: [skipped.id], status: 'SCHEDULED' }))
    expect(res.status).toBe(200)
    expect(await prisma.job.findUnique({ where: { id: skipped.id } })).toMatchObject({
      status: 'SCHEDULED', clientRate: 100, subcontractorRate: 65, cancellationFee: null,
    })
  })
})

describe('the February data fixes', () => {
  it('can no longer be re-run', () => {
    expect(existsSync(path.join(process.cwd(), 'app/api/admin/data-corrections/route.ts'))).toBe(false)
  })
})
