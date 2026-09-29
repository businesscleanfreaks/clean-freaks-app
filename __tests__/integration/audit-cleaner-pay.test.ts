/**
 * Cleaner pay: does the Payables screen show the same money the payment then
 * records, and do the other screens agree with it?
 *
 * Every test asserts the CORRECT behaviour, so it fails while the bug exists
 * and becomes a regression test once it is fixed.
 *
 * The clock: Payables only looks at the current month (billing start = the 1st)
 * and only at cleans dated on or before "today", and the pause / change-going-
 * forward routes refuse dates before today. So each scenario pins the JS clock
 * (Date only · timers stay real) to a day of the REAL current month, and moves
 * it forward where the story needs time to pass.
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { ensureOperationalDataForDateRange } from '@/lib/operational-reconciliation'
import { GET as getPayables } from '@/app/api/payables/data/route'
import { POST as postPayment } from '@/app/api/subcontractors/[id]/payments/route'
import { GET as getCleaners } from '@/app/api/cleaners/data/route'
import { GET as getProfile } from '@/app/api/cleaners/[id]/profile/route'
import { POST as pauseSchedule } from '@/app/api/schedules/[id]/pause/route'
import { POST as changeGoingForward } from '@/app/api/schedules/[id]/change-going-forward/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { GET as clientOverview } from '@/app/api/dashboard/client-overview/route'

// ── Clock and dates ─────────────────────────────────────────────────────────
// Taken from the real clock BEFORE anything is faked.
const REAL = new Date()
const Y = REAL.getUTCFullYear()
const M = REAL.getUTCMonth() // 0-based
const PERIOD = `${Y}-${String(M + 1).padStart(2, '0')}`
/** A service day of the current month, stored as the app stores it (noon UTC). */
const day = (d: number) => new Date(Date.UTC(Y, M, d, 12, 0, 0))
const ymd = (d: Date) => d.toISOString().slice(0, 10)
/** Pin "now" to a day of the current month, mid-afternoon UTC. */
const setClock = (d: number, hour = 15) => vi.setSystemTime(new Date(Date.UTC(Y, M, d, hour, 0, 0)))

beforeEach(async () => {
  vi.useRealTimers()
  await resetDb()
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

// ── Seeding ─────────────────────────────────────────────────────────────────
async function seedAccount(opts: {
  name: string
  payType: 'FLAT_RATE' | 'PER_CLEAN'
  subRate: number
  clientRate: number
  start: Date
  end?: Date
}) {
  const sub = await prisma.subcontractor.create({ data: { name: `${opts.name} Cleaner` } })
  const client = await prisma.client.create({
    data: { name: opts.name, billingType: opts.payType, cleanerPayType: opts.payType, startDate: opts.start },
  })
  const location = await prisma.location.create({
    data: { clientId: client.id, name: `${opts.name} Site`, address: '1 Main St' },
  })
  const schedule = await prisma.schedule.create({
    data: {
      locationId: location.id,
      subcontractorId: sub.id,
      frequency: 'WEEKLY',
      daysOfWeek: JSON.stringify([opts.start.getUTCDay()]),
      timeType: 'SPECIFIC',
      startTime: '09:00',
      defaultClientRate: opts.clientRate,
      defaultSubcontractorRate: opts.subRate,
      clientPayType: opts.payType,
      subcontractorPayType: opts.payType,
      startDate: opts.start,
      endDate: opts.end ?? null,
    },
  })
  // The app's own generator, so the cleans are exactly the ones the calendar has.
  await regenerateJobsForSchedule(schedule.id, { effectiveDate: schedule.startDate, rebuildDraftInvoicedJobs: true })
  // The generator only builds upcoming cleans; the month's past cleans are
  // materialised by the read-time reconciliation every screen runs. Run it now,
  // as if the calendar had been opened, so the history exists before any edit.
  await ensureOperationalDataForDateRange({ startDate: day(1), endDate: new Date(), surface: 'calendar', force: true })
  return { sub, client, location, schedule }
}

/** The first day of this month that falls on the same weekday as `d`. */
const firstSameWeekday = (d: number) => ((d - 1) % 7) + 1

// ── Screens ─────────────────────────────────────────────────────────────────
interface PayablesAccount { id: string; owed: number; safeOwed: number; payableItemIds: string[]; itemKind?: string; cleans: Array<{ date: string; amount: number }> }
interface PayablesCleaner { id: string; total: number; accounts: PayablesAccount[] }

async function payables() {
  const res = await getPayables(new Request(`http://test/api/payables/data?period=${PERIOD}`))
  expect(res.status).toBe(200)
  return (await res.json()) as { cleaners: PayablesCleaner[] }
}

/** Every Payables account row for this cleaner + client in the current month. */
async function payablesAccounts(subId: string, clientId: string) {
  const body = await payables()
  const cleaner = body.cleaners.find(c => c.id === subId)
  return (cleaner?.accounts ?? []).filter(a => a.id.startsWith(`${clientId}:`) && a.id.endsWith(PERIOD))
}

const payablesOwed = async (subId: string, clientId: string) =>
  (await payablesAccounts(subId, clientId)).reduce((s, a) => s + a.owed, 0)

/**
 * Pay exactly as the Payables "Mark paid" bar does: the checked accounts'
 * payableItemIds as jobIds, then, if the invoice gate answers 409, the
 * operator confirms "Pay anyway?" and it retries with confirmNoInvoice.
 */
async function payLikePayablesUi(subId: string, accounts: PayablesAccount[]) {
  const jobIds = Array.from(new Set(accounts.filter(a => a.itemKind !== 'addon').flatMap(a => a.payableItemIds)))
  const addOnIds = Array.from(new Set(accounts.filter(a => a.itemKind === 'addon').flatMap(a => a.payableItemIds)))
  const body = { jobIds, addOnIds, datePaid: ymd(new Date()), notes: 'Method: Zelle · Ref: T1' }
  const send = (b: object) =>
    postPayment(new Request('http://test/pay', { method: 'POST', body: JSON.stringify(b) }), { params: { id: subId } })
  let res = await send(body)
  if (res.status === 409) {
    const gate = await res.clone().json()
    if (gate?.code === 'NO_MATCHING_CLEANER_INVOICE') res = await send({ ...body, confirmNoInvoice: true })
  }
  return { status: res.status, body: await res.json() }
}

const recordedTotal = async (subId: string) =>
  (await prisma.subcontractorPayment.findMany({ where: { subcontractorId: subId } })).reduce(
    (s, p) => s + p.totalAmount,
    0,
  )

async function cleanersPageOwed(subId: string, clientId: string) {
  const res = await getCleaners(new Request(`http://test/api/cleaners/data?period=${PERIOD}`))
  const body = await res.json()
  const row = body.cleaners.find((c: { id: string }) => c.id === subId)
  return (row?.accounts ?? [])
    .filter((a: { clientId: string }) => a.clientId === clientId)
    .reduce((s: number, a: { owed: number }) => s + a.owed, 0)
}

async function profileOwed(subId: string) {
  const res = await getProfile(new Request(`http://test/api/cleaners/${subId}/profile?period=${PERIOD}`), {
    params: { id: subId },
  })
  return (await res.json()).owedNow as number
}

async function dashboardCleanerCost(clientName: string) {
  const res = await clientOverview(new Request(`http://test/dash?year=${Y}&month=${M}`) as never)
  const body = await res.json()
  const row = body.clients.find((c: { name: string } | null) => c?.name === clientName)
  return row?.periodCleanerCost as number | undefined
}

// ═════════════════════════════════════════════════════════════════════════════
describe('1 · cancelled clean with a gas fee', () => {
  // A cleaner whose clean is cancelled with a $20 gas fee is shown $20 owed but paid their full $150 rate.
  it('records the $20 fee that Payables shows, not the $150 clean rate', async () => {
    setClock(24)
    // A per-clean account with a single clean on the 10th, $150 to the cleaner.
    const { sub, client } = await seedAccount({
      name: 'Corner Cafe', payType: 'PER_CLEAN', subRate: 150, clientRate: 250, start: day(10), end: day(10),
    })
    const jobs = await prisma.job.findMany({ where: { subcontractorId: sub.id } })
    expect(jobs).toHaveLength(1)
    const job = jobs[0]
    expect(job.subcontractorRate).toBe(150)

    // Cancelled from the calendar exactly as use-job-detail.ts does it.
    const cancel = await putJob(
      new Request(`http://test/api/jobs/${job.id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'CANCELLED', notes: 'Cancelled: Client cancelled', cancellationFee: 20 }),
      }),
      { params: { id: job.id } },
    )
    expect(cancel.status).toBe(200)

    const accounts = await payablesAccounts(sub.id, client.id)
    const shown = accounts.reduce((s, a) => s + a.owed, 0)
    const paid = await payLikePayablesUi(sub.id, accounts)
    const recorded = await recordedTotal(sub.id)
    console.log('[S1] payables owed =', shown, '| clean row amount =', accounts[0]?.cleans.map(c => c.amount),
      '| POST status =', paid.status, '| recorded totalAmount =', recorded)

    expect(shown).toBe(20)
    expect(paid.status).toBe(201)
    expect(recorded).toBe(20)
  })

  // The same Payables row lists the cancelled clean at $150 while its total says $20.
  it('lists the cancelled clean at its $20 fee inside the Payables row', async () => {
    setClock(24)
    const { sub, client } = await seedAccount({
      name: 'Corner Cafe', payType: 'PER_CLEAN', subRate: 150, clientRate: 250, start: day(10), end: day(10),
    })
    const job = await prisma.job.findFirstOrThrow({ where: { subcontractorId: sub.id } })
    expect(job.subcontractorRate).toBe(150)
    await putJob(
      new Request(`http://test/api/jobs/${job.id}`, {
        method: 'PUT',
        body: JSON.stringify({ status: 'CANCELLED', notes: 'Cancelled: Client cancelled', cancellationFee: 20 }),
      }),
      { params: { id: job.id } },
    )
    const [account] = await payablesAccounts(sub.id, client.id)
    expect(account.cleans.map(c => c.amount)).toEqual([20])
  })
})

// ═════════════════════════════════════════════════════════════════════════════
describe('2 · a flat month split in two by a schedule change', () => {
  // Changing a flat-rate schedule mid-month makes Payables owe the cleaner the $1,200 month twice.
  it('change-going-forward mid-month: Payables owes the $1,200 month once', async () => {
    setClock(24)
    // Weekly on the 24th's weekday, from the first such day: cleans 3/10/17/24 (in Sept).
    const { sub, client, location, schedule } = await seedAccount({
      name: 'Bigco Offices', payType: 'FLAT_RATE', subRate: 1200, clientRate: 2000, start: day(firstSameWeekday(24)),
    })

    // Operator moves the start time from today onward (same rates, same cleaner).
    const res = await changeGoingForward(
      new Request('http://test/cgf', {
        method: 'POST',
        body: JSON.stringify({
          locationId: location.id,
          frequency: 'WEEKLY',
          daysOfWeek: schedule.daysOfWeek,
          startDate: ymd(day(24)),
          defaultClientRate: 2000,
          defaultSubcontractorRate: 1200,
          clientPayType: 'FLAT_RATE',
          subcontractorPayType: 'FLAT_RATE',
          subcontractorId: sub.id,
          timeType: 'SPECIFIC',
          startTime: '10:00',
        }),
      }),
      { params: { id: schedule.id } },
    )
    expect(res.status).toBe(200)

    const accounts = await payablesAccounts(sub.id, client.id)
    const owed = accounts.reduce((s, a) => s + a.owed, 0)
    const cleaners = await cleanersPageOwed(sub.id, client.id)
    const profile = await profileOwed(sub.id)
    const dashboard = await dashboardCleanerCost('Bigco Offices')
    console.log('[S2 cgf] payables rows', accounts.map(a => ({ owed: a.owed, cleans: a.cleans.map(c => c.date.slice(0, 10)) })))
    console.log('[S2 cgf] payables owed =', owed, 'in', accounts.length, 'rows', accounts.map(a => a.owed),
      '| cleaners page =', cleaners, '| profile =', profile, '| dashboard periodCleanerCost =', dashboard)

    const paid = await payLikePayablesUi(sub.id, accounts)
    const recorded = await recordedTotal(sub.id)
    console.log('[S2 cgf] POST status =', paid.status, '| recorded =', recorded,
      '| obligations =', await prisma.subcontractorPaymentCoverage.count())

    expect(owed).toBe(1200)
    expect(recorded).toBe(1200)
  })

  // Pausing a flat-rate schedule for a couple of days mid-month makes Payables owe the month twice.
  it('pause mid-month: Payables owes the $1,200 month once', async () => {
    setClock(24)
    // Weekly on the 28th's weekday: cleans 7/14/21 before the pause, 28 after it (in Sept).
    const { sub, client, schedule } = await seedAccount({
      name: 'Bigco Offices', payType: 'FLAT_RATE', subRate: 1200, clientRate: 2000, start: day(firstSameWeekday(28)),
    })

    const res = await pauseSchedule(
      new Request('http://test/pause', {
        method: 'POST',
        body: JSON.stringify({ pauseFrom: ymd(day(24)), pauseTo: ymd(day(25)), billing: 'reduce' }),
      }),
      { params: { id: schedule.id } },
    )
    expect(res.status).toBe(200)

    // Four days later, the resumed clean on the 28th has happened.
    setClock(28)
    const accounts = await payablesAccounts(sub.id, client.id)
    const owed = accounts.reduce((s, a) => s + a.owed, 0)
    const cleaners = await cleanersPageOwed(sub.id, client.id)
    const profile = await profileOwed(sub.id)
    const dashboard = await dashboardCleanerCost('Bigco Offices')
    console.log('[S2 pause] payables owed =', owed, 'in', accounts.length, 'rows', accounts.map(a => a.owed),
      '| cleaners page =', cleaners, '| profile =', profile, '| dashboard periodCleanerCost =', dashboard)

    // And what paying it through the Payables bar actually records.
    const paid = await payLikePayablesUi(sub.id, accounts)
    const recorded = await recordedTotal(sub.id)
    const coverage = await prisma.subcontractorPaymentCoverage.findMany({ select: { obligationKey: true, amount: true } })
    console.log('[S2 pause] POST status =', paid.status, '| recorded =', recorded, '| obligations =', coverage)

    expect(owed).toBe(1200)
    expect(recorded).toBe(1200)
    expect(coverage).toHaveLength(1)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
describe('3 · paying a flat month before it is over', () => {
  // A cleaner paid for the month on the 12th shows the whole $1,200 owed again once the rest of the month's cleans happen.
  it('owes nothing more for the month once it has been paid', async () => {
    setClock(12)
    // Weekly from the 3rd: cleans 3/10 past on the 12th, 17/24 still to come.
    const { sub, client } = await seedAccount({
      name: 'Bigco Offices', payType: 'FLAT_RATE', subRate: 1200, clientRate: 2000, start: day(3),
    })

    const before = await payablesAccounts(sub.id, client.id)
    const first = await payLikePayablesUi(sub.id, before)
    console.log('[S3] on the 12th payables owed =', before.reduce((s, a) => s + a.owed, 0),
      '| paid', before.flatMap(a => a.payableItemIds).length, 'cleans | POST status =', first.status,
      '| recorded =', await recordedTotal(sub.id))
    expect(first.status).toBe(201)
    expect(await recordedTotal(sub.id)).toBe(1200)

    // Later in the month: the 17th and 24th have happened.
    setClock(24)
    const after = await payablesAccounts(sub.id, client.id)
    const owedAfter = after.reduce((s, a) => s + a.owed, 0)
    const cleaners = await cleanersPageOwed(sub.id, client.id)
    const profile = await profileOwed(sub.id)
    const second = after.length > 0 ? await payLikePayablesUi(sub.id, after) : null
    console.log('[S3] on the 24th payables owed =', owedAfter, '| cleaners page =', cleaners, '| profile =', profile,
      '| paying it again: status =', second?.status, second?.body?.code, second?.body?.error)

    expect(owedAfter).toBe(0)
  })
})

// ═════════════════════════════════════════════════════════════════════════════
describe('4 · flat rate after a rate-forward', () => {
  // Payables shows the cleaner the new $3,400 monthly rate but the payment records the old $3,000.
  it('records the same monthly amount Payables shows', async () => {
    setClock(24)
    // Cleans 3/10/17/24 snapshotted at $3,000...
    const { sub, client, schedule } = await seedAccount({
      name: 'Bigco Offices', payType: 'FLAT_RATE', subRate: 3000, clientRate: 5000, start: day(3),
    })
    // ...then the schedule is rated forward to $3,400 without touching past cleans.
    await prisma.schedule.update({ where: { id: schedule.id }, data: { defaultSubcontractorRate: 3400 } })

    const accounts = await payablesAccounts(sub.id, client.id)
    const shown = accounts.reduce((s, a) => s + a.owed, 0)
    const cleaners = await cleanersPageOwed(sub.id, client.id)
    const paid = await payLikePayablesUi(sub.id, accounts)
    const recorded = await recordedTotal(sub.id)
    console.log('[S4] payables owed =', shown, '| cleaners page =', cleaners, '| POST status =', paid.status,
      '| recorded =', recorded)

    expect(paid.status).toBe(201)
    expect(recorded).toBe(shown)
  })
})
