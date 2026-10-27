/**
 * Josh's cleanup (2026-10-20): "Remove test clients and their test invoices
 * and payments. Review the 13 old invoices and 52 early cleans, and remove
 * entries confirmed to be test data, duplicates or mistakes. Keep real work,
 * real payments, payment history and money clients still owe." Plus Ana Lina
 * on the standard timing: last month's work paid early the next month.
 *
 *   npx tsx scripts/cleanup-test-data.ts            # look only
 *   npx tsx scripts/cleanup-test-data.ts --apply    # remove
 *
 * Reads DATABASE_URL. Runs on the practice copy (or a local copy) unless
 * CLEANUP_TARGET=live is set. Take a backup first (pg_dump), as Josh asked.
 *
 * What it removes, and only that:
 *   - the test clients below with everything under them (places, schedules,
 *     cleans, extras, their test invoices);
 *   - payments to the test cleaners and test vendors, but only when every
 *     line of the payment is for a test client (otherwise it stops);
 *   - the test cleaners and test vendors themselves;
 *   - the duplicate draft of 1440's May invoice, and the eight old app
 *     invoices for real clients (Josh, Oct 21: none are real; billing is
 *     kept outside the app), leaving their cleans in place;
 *   - Design Studio's stray visits, which old code put on days its schedule
 *     never had (not paid, not on a sent invoice);
 *   - the old spreadsheet-table fields on each client (clientPrice,
 *     cleanerPayout, revenue, recurring, frequency, the add-on name, price,
 *     frequency and payout). No screen reads
 *     them, only three routes nothing calls, but they still came back from
 *     /api/clients with 2024 figures (Josh, Oct 23: "clear them").
 * The early cleans before a schedule's start are real work (the clients
 * started earlier: Dordick Oct 2025, Rajiv Feb 2025, Natally Apr 23, Design
 * Studio Mar 25) and stay.
 */
import { PrismaClient } from '@prisma/client'
import { findStrayVisits } from '../lib/visit-overrides-backfill'
import { removeJobsFromDraftInvoices } from '../lib/job-cancellation'
import { hasFinalInvoice } from '../lib/invoice-status'

const TEST_CLIENTS = ['zzQaNewClient', 'zzQAClener', 'ZZ QA - Mon+Thu', 'zzQaTEst05', 'Demo']
// Amy's Angels only ever worked for the Demo test client (Josh: remove, Oct 21).
const TEST_CLEANERS = ['zzTestClener2', 'ZZQAClenerTest', 'zzzTestClener12', "Amy's Angels"]
const TEST_VENDORS = ['TesterQA', 'TestQAVendor12', 'zzVendor3']
const DUPLICATE_INVOICES = ['INV-20260530-0003'] // second copy of INV-20260530-0002
const OLD_TABLE_PRICES = [
  'clientPrice', 'cleanerPayout', 'revenue', 'recurring', 'frequency',
  'addon1Name', 'addon1ClientPrice', 'addon1Frequency', 'addon1CleanerPayout',
  'addon2Name', 'addon2ClientPrice', 'addon2Frequency', 'addon2CleanerPayout',
] as const
// Josh, Oct 21: "remove all eight old app invoices, including Burbank's $1,342
// test invoice. None are real invoices in the app. Our real billing records are
// outside the app." The cleans on them stay; only the invoices go.
const OLD_APP_INVOICES = [
  'INV-20260521-0003', 'INV-20260530-0002', 'INV-20260603-0002', 'INV-20260614-0001',
  'INV-20260619-0004', 'INV-20260805-0001', 'INV-20260819-0001', 'INV-20260907-0001',
]
const STRAY_CLIENTS = ['Design Studio VOID']
const STRAYS_SINCE = new Date('2026-01-01T00:00:00.000Z')
const STANDARD_TIMING = { cleaner: 'Ana Lina', cadence: 'END_OF_MONTH' } // payable once the month is over

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set.')
  const { hostname, username } = new URL(url)
  const practice = decodeURIComponent(username).includes('zzflhgptpiruvrmzefws') || ['localhost', '127.0.0.1'].includes(hostname)
  if (!practice && process.env.CLEANUP_TARGET !== 'live') {
    throw new Error(`Refusing: ${hostname} is not the practice copy. Set CLEANUP_TARGET=live for the real app (after a backup).`)
  }
  const apply = process.argv.includes('--apply')
  console.log(`${practice ? 'Practice/local copy' : 'LIVE app'} (${hostname}) · ${apply ? 'REMOVING' : 'looking only'}\n`)
  const db = new PrismaClient()

  try {
    const clients = await db.client.findMany({ where: { name: { in: TEST_CLIENTS } }, select: { id: true, name: true } })
    const testClientIds = new Set(clients.map(c => c.id))
    const cleaners = await db.subcontractor.findMany({ where: { name: { in: TEST_CLEANERS } }, select: { id: true, name: true } })
    const vendors = await db.vendor.findMany({ where: { name: { in: TEST_VENDORS } }, select: { id: true, name: true } })

    // Test cleaners and vendors must not hold real work.
    const realWork = await db.job.count({
      where: {
        OR: [{ subcontractorId: { in: cleaners.map(c => c.id) } }, { vendorId: { in: vendors.map(v => v.id) } }],
        location: { clientId: { notIn: [...testClientIds] } },
      },
    })
    if (realWork > 0) throw new Error(`A test cleaner or vendor has ${realWork} clean(s) at real clients: stopping.`)

    // Payments to them: every line must be for a test client, or nothing goes.
    const cleanerPayments = await db.subcontractorPayment.findMany({
      where: { subcontractorId: { in: cleaners.map(c => c.id) } },
      select: { id: true, lineItems: { select: { job: { select: { location: { select: { clientId: true } } } }, addOnService: { select: { schedule: { select: { location: { select: { clientId: true } } } } } } } } },
    })
    const vendorPayments = await db.vendorPayment.findMany({
      where: { vendorId: { in: vendors.map(v => v.id) } },
      select: { id: true, lineItems: { select: { job: { select: { location: { select: { clientId: true } } } }, addOnService: { select: { schedule: { select: { location: { select: { clientId: true } } } }, job: { select: { location: { select: { clientId: true } } } } } } } } },
    })
    type Line = { job?: { location: { clientId: string } } | null; addOnService?: { schedule?: { location: { clientId: string } } | null; job?: { location: { clientId: string } } | null } | null }
    const lineClient = (l: Line) => l.job?.location.clientId ?? l.addOnService?.schedule?.location.clientId ?? l.addOnService?.job?.location.clientId ?? null
    for (const pay of [...cleanerPayments, ...vendorPayments]) {
      const outside = (pay.lineItems as Line[]).filter(l => { const c = lineClient(l); return c !== null && !testClientIds.has(c) })
      if (outside.length > 0) throw new Error(`Payment ${pay.id} has ${outside.length} line(s) for real clients: stopping.`)
    }

    const invoices = await db.invoice.findMany({
      where: { OR: [{ clientId: { in: [...testClientIds] } }, { invoiceNumber: { in: [...DUPLICATE_INVOICES, ...OLD_APP_INVOICES] } }] },
      select: { id: true, invoiceNumber: true, status: true, totalAmount: true, client: { select: { name: true } } },
    })

    const strays = (await findStrayVisits(db, { since: STRAYS_SINCE })).filter(s => STRAY_CLIENTS.includes(s.client))
    const strayJobs = (await db.job.findMany({
      where: { id: { in: strays.map(s => s.jobId) }, subcontractorPaid: false, vendorPaid: false },
      select: { id: true, date: true, schedule: { select: { startDate: true } }, invoiceLineItems: { select: { invoice: { select: { status: true } } } } },
    // Only strays inside the schedule's own run: the ones before its start are
    // the early cleans, which are real work and stay.
    })).filter(j => !j.schedule || j.date >= j.schedule.startDate)
    const removableStrays = strayJobs.filter(j => !hasFinalInvoice(j.invoiceLineItems))

    const counts = await Promise.all(clients.map(async c => ({
      name: c.name,
      jobs: await db.job.count({ where: { location: { clientId: c.id } } }),
      schedules: await db.schedule.count({ where: { location: { clientId: c.id } } }),
    })))

    console.log('Test clients (with places, schedules, cleans, extras and invoices):')
    for (const c of counts) console.log(`  - ${c.name}: ${c.schedules} schedule(s), ${c.jobs} clean(s)`)
    console.log(`Test cleaners: ${cleaners.map(c => c.name).join(', ') || 'none'} · payments ${cleanerPayments.length}`)
    console.log(`Test vendors: ${vendors.map(v => v.name).join(', ') || 'none'} · payments ${vendorPayments.length}`)
    console.log('Invoices:')
    for (const i of invoices) console.log(`  - ${i.invoiceNumber} · ${i.client.name} · ${i.status} · $${i.totalAmount}${DUPLICATE_INVOICES.includes(i.invoiceNumber) ? ' (duplicate)' : OLD_APP_INVOICES.includes(i.invoiceNumber) ? ' (old app invoice)' : ''}`)
    console.log(`Stray visits (${STRAY_CLIENTS.join(', ')}): ${removableStrays.map(j => j.date.toISOString().slice(0, 10)).join(', ') || 'none'}${strayJobs.length > removableStrays.length ? ` · ${strayJobs.length - removableStrays.length} kept (sent or paid invoice)` : ''}`)
    const oldPrices = await db.client.count({ where: { OR: OLD_TABLE_PRICES.map(f => ({ [f]: { not: null } })) } })
    console.log(`Old spreadsheet-table fields: ${oldPrices} client(s) still carry some`)
    const ana = await db.subcontractor.findFirst({ where: { name: STANDARD_TIMING.cleaner }, select: { id: true, paymentCadence: true } })
    console.log(`${STANDARD_TIMING.cleaner}: pay timing ${ana?.paymentCadence ?? '(not found)'} -> ${STANDARD_TIMING.cadence}`)

    if (!apply) { console.log('\nNothing changed. Add --apply to remove.'); return }

    await db.$transaction(async tx => {
      await tx.subcontractorPayment.deleteMany({ where: { id: { in: cleanerPayments.map(p => p.id) } } })
      await tx.vendorPayment.deleteMany({ where: { id: { in: vendorPayments.map(p => p.id) } } })
      await tx.invoice.deleteMany({ where: { id: { in: invoices.map(i => i.id) } } })
      await tx.client.deleteMany({ where: { id: { in: [...testClientIds] } } })
      await tx.subcontractor.deleteMany({ where: { id: { in: cleaners.map(c => c.id) } } })
      await tx.vendor.deleteMany({ where: { id: { in: vendors.map(v => v.id) } } })
      const strayIds = removableStrays.map(j => j.id)
      await removeJobsFromDraftInvoices(tx, strayIds)
      await tx.job.deleteMany({ where: { id: { in: strayIds } } })
      if (ana) await tx.subcontractor.update({ where: { id: ana.id }, data: { paymentCadence: STANDARD_TIMING.cadence } })
      await tx.client.updateMany({ data: Object.fromEntries(OLD_TABLE_PRICES.map(f => [f, null])) })
    }, { maxWait: 20_000, timeout: 120_000 })
    console.log('\nDone.')
  } finally {
    await db.$disconnect()
  }
}

main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
