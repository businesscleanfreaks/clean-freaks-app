/**
 * Bring the app in line with Josh's client roster, one change at a time,
 * through the app's own routes and rebuild code (not raw SQL), so the result
 * is what the screens would have produced.
 *
 *   ROSTER_SPEC=<spec.json> DATABASE_URL=<practice> \
 *     npx vitest run --config vitest.loader.config.ts            # look only
 *   ... ROSTER_APPLY=1 npx vitest run --config vitest.loader.config.ts   # do it
 *
 * The spec (clients, contacts, prices) stays outside the repository: it holds
 * client contact details. Runs ONLY against the practice copy unless
 * ROSTER_TARGET=live is set. On the practice copy, client emails are written
 * as undeliverable practice.invalid addresses, as the practice scrub does.
 *
 * Run as a vitest file because the routes it calls ask for a signed-in user;
 * here that check is stubbed, the same way the integration tests do it.
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'roster-loader', email: 'roster-loader@practice.invalid', name: 'Roster loader' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))

import { readFileSync } from 'fs'
import { prisma } from '@/lib/db'
import { ensureJobsForDateRange, regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { calculateScheduleDates } from '@/lib/schedule-dates'
import { removeJobsFromDraftInvoices } from '@/lib/job-cancellation'
import { hasFinalInvoice } from '@/lib/invoice-status'
import { POST as changeGoingForward } from '@/app/api/schedules/[id]/change-going-forward/route'
import { PUT as putSchedule, DELETE as deleteSchedule } from '@/app/api/schedules/[id]/route'
import { PUT as putClient } from '@/app/api/clients/[id]/route'
import { DELETE as deleteVendor } from '@/app/api/vendors/[id]/route'
import { DELETE as deleteAddOn } from '@/app/api/add-on-services/[id]/route'
import { PUT as putJob } from '@/app/api/jobs/[id]/route'
import { POST as createJob } from '@/app/api/jobs/route'
import { POST as pauseSchedule } from '@/app/api/schedules/[id]/pause/route'
import { businessNow, businessTodayKey } from '@/lib/business-time'

type Days = number[]
interface ScheduleSpec {
  frequency: string
  days?: Days
  monthlyPattern?: Record<string, unknown>
  begin: string
  end: string
  start: string
  endDate?: string
  clientRate: number
  clientPayType: 'FLAT_RATE' | 'PER_CLEAN'
  cleaner: string
  cleanerRate: number
  cleanerPayType: 'FLAT_RATE' | 'PER_CLEAN'
  addOns?: AddOnSpec[]
}
interface AddOnSpec { description: string; clientRate: number; cleanerRate: number; frequency: string }
interface ClientSpec {
  name: string
  billingType: 'FLAT_RATE' | 'PER_CLEAN'
  cleanerPayType: 'FLAT_RATE' | 'PER_CLEAN'
  startDate: string
  payMethod: string | null
  contact: { name: string; email: string | null; phone: string | null } | null
  notes?: string
  locations: Array<{ name: string; address: string; schedules: ScheduleSpec[] }>
}
interface Spec {
  today: string
  historyFrom: string
  newCleaners: Array<{ name: string; notes?: string }>
  newClients: ClientSpec[]
  renames: Array<{ from: string; to: string }>
  payMethods: Array<{ client: string; payMethod: string; note?: string }>
  removeAddOns: Array<{ client: string; clientRate: number }>
  /** Each change starts on its own real date (`effective`), not one date for all. */
  /** `carryAddOns: false`: the plan's monthly extras end with the old terms
   * (Sam Darring's $30 supplies when he went per clean, Nov 6). */
  changes: Array<{ client: string; location?: string; effective?: string; set: Record<string, unknown>; addOns?: AddOnSpec[]; carryAddOns?: boolean }>
  /** Week parity for an every-N-weeks schedule. Without `from`, the whole
   * interval: re-anchoring part of one leaves the earlier months on the old
   * weeks while a later rebuild fills them on the new ones (doubles). */
  cadenceShifts: Array<{ client: string; clientRate: number; anchor: string; from?: string }>
  /** `deactivate`: the client is over too, not only the plan (Knox, Oct 23). */
  ends: Array<{ client: string; endDate: string; deactivate?: boolean }>
  stops: Array<{ client: string }>
  removeSchedules: Array<{ client: string; location: string }>
  deleteVendors: string[]
  /** Fallback start date for changes without their own `effective`. Defaults to today. */
  changesEffective?: string
  visitEdits?: Array<{
    client: string
    location?: string
    date: string
    remove?: boolean
    /** Skipped: cancelled, kept on the calendar. */
    skip?: boolean
    moveTo?: string
    note?: string
    set?: { cleaner?: string; clientRate?: number; cleanerRate?: number; begin?: string; end?: string }
    /** An extra done on this one visit (Rajiv's windows on Oct 6). */
    addOn?: { description: string; clientRate: number; cleanerRate: number }
  }>
  oneOffs?: Array<{
    client: string
    location?: string
    date: string
    begin?: string
    end?: string
    clientRate: number
    cleaner?: string
    vendor?: string
    cleanerRate: number
    notes?: string
    isTrial?: boolean
  }>
  /** Open-ended (no `to`) or dated pauses, through the pause route. */
  pauses?: Array<{ client: string; from: string; to?: string }>
  clientNotes?: Array<{ client: string; note: string }>
  /** Visits that are trial visits (job.isTrial), e.g. a trial on a schedule. */
  trialVisits?: Array<{ client: string; from: string; to: string; note?: string }>
  /** Addresses learned after a client was added. */
  addresses?: Array<{ client: string; location: string; address: string }>
}

const spec: Spec = JSON.parse(readFileSync(process.env.ROSTER_SPEC ?? '', 'utf8'))
const APPLY = process.env.ROSTER_APPLY === '1'
const dbUser = decodeURIComponent(new URL(process.env.DATABASE_URL ?? 'postgres://x@x/x').username)
const dbHost = new URL(process.env.DATABASE_URL ?? 'postgres://x@x/x').hostname
// A local database (a rehearsal copy on this machine) is treated like the
// practice copy: undeliverable emails, no ROSTER_TARGET needed.
const PRACTICE = dbUser.includes('zzflhgptpiruvrmzefws') || dbHost === 'localhost' || dbHost === '127.0.0.1'
// The routes' transactions are a handful of queries, done in milliseconds next
// to the database. Run from far away, each query is a long round trip and the
// 5 second default runs out (a change going forward failed at 5.3s), so the
// loader allows more time. The app itself is unchanged.
const transaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>
;(prisma as unknown as { $transaction: unknown }).$transaction = (arg: unknown, opts?: object) =>
  typeof arg === 'function' ? transaction(arg, { maxWait: 20_000, timeout: 60_000, ...opts }) : transaction(arg, opts)
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const iso = (d: Date) => d.toISOString().slice(0, 10)
const log: string[] = []
const say = (line: string) => { log.push(line); console.log(line) }
const req = (body: unknown, method = 'POST') =>
  new Request('http://loader/api', { method, body: body === undefined ? undefined : JSON.stringify(body) })

async function cleanerId(name: string): Promise<string> {
  const found = await prisma.subcontractor.findFirst({ where: { name: { equals: name, mode: 'insensitive' } } })
  if (found) return found.id
  // A look-only run adds no one, so a cleaner this spec adds is not there yet.
  if (!APPLY && spec.newCleaners.some(c => c.name.toLowerCase() === name.toLowerCase())) return `(new) ${name}`
  throw new Error(`No cleaner called "${name}"`)
}

/**
 * The client's running schedules, newest first. With `orLatest`, a client
 * with none running (paused or ended by an earlier run) gets its latest plans
 * instead, so a re-run can see that its change is already made.
 */
async function activeSchedules(client: string, location?: string, opts?: { orLatest?: boolean }) {
  const where = {
    isActive: true,
    location: { client: { name: { in: knownAs(client) } }, ...(location ? { name: location } : {}) },
  }
  const include = { location: { include: { client: true } }, recurringAddOnServices: true } as const
  const all = await prisma.schedule.findMany({
    where: { ...where, OR: [{ endDate: null }, { endDate: { gte: noon(spec.today) } }] },
    include,
    orderBy: { startDate: 'desc' },
  })
  if (all.length > 0) return all
  if (opts?.orLatest) {
    const latest = await prisma.schedule.findMany({ where, include, orderBy: { startDate: 'desc' } })
    if (latest.length > 0) return latest
  }
  throw new Error(`No running schedule for ${client}${location ? ` · ${location}` : ''}`)
}

/** Visits that can be removed: nothing paid, not on a sent or paid invoice. */
async function removeVisits(where: Record<string, unknown>, label: string) {
  const visits = await prisma.job.findMany({
    where: { ...where, subcontractorPaid: false, vendorPaid: false },
    select: { id: true, date: true, invoiceLineItems: { select: { invoice: { select: { status: true } } } } },
  })
  const removable = visits.filter(v => !hasFinalInvoice(v.invoiceLineItems))
  const kept = visits.length - removable.length
  say(`    ${label}: ${removable.length} visit(s) to remove${kept ? `, ${kept} kept (sent or paid invoice)` : ''}`)
  if (APPLY && removable.length > 0) {
    const ids = removable.map(v => v.id)
    await prisma.$transaction(async tx => {
      await removeJobsFromDraftInvoices(tx, ids)
      await tx.job.deleteMany({ where: { id: { in: ids } } })
    })
  }
}

/** A client's name, or the name it had before a rename in this spec (so a
 * look-only run, which renames nothing, still finds it). */
const knownAs = (name: string) => [name, ...spec.renames.filter(r => r.to === name).map(r => r.from)]

const emailFor = (clientId: string, role: 'billing' | 'contact', real: string | null) =>
  !real ? null : PRACTICE ? `client-${clientId.slice(0, 8)}-${role}@practice.invalid` : real

describe('roster load', () => {
  it('brings the app in line with the roster', { timeout: 30 * 60 * 1000 }, async () => {
    if (!PRACTICE && process.env.ROSTER_TARGET !== 'live') {
      throw new Error(`Refusing: ${new URL(process.env.DATABASE_URL ?? '').host} is not the practice copy. Set ROSTER_TARGET=live to load the real app.`)
    }
    say(`Target: ${PRACTICE ? 'PRACTICE copy' : 'LIVE app'} (${new URL(process.env.DATABASE_URL!).host}) · ${APPLY ? 'APPLYING' : 'looking only'}`)

    say('\n1. New cleaners')
    for (const c of spec.newCleaners) {
      const exists = await prisma.subcontractor.findFirst({ where: { name: { equals: c.name, mode: 'insensitive' } } })
      say(`  - ${c.name}: ${exists ? 'already there' : 'add'}`)
      if (APPLY && !exists) await prisma.subcontractor.create({ data: { name: c.name, notes: c.notes ?? null } })
    }

    say('\n2. New clients')
    for (const c of spec.newClients) {
      const exists = await prisma.client.findFirst({ where: { name: c.name } })
      if (exists) { say(`  - ${c.name}: already there, skipped`); continue }
      say(`  - ${c.name}: add (${c.locations.reduce((n, l) => n + l.schedules.length, 0)} schedule(s))`)
      if (!APPLY) continue
      const client = await prisma.client.create({
        data: {
          name: c.name,
          billingType: c.billingType,
          cleanerPayType: c.cleanerPayType,
          startDate: noon(c.startDate),
          payMethod: c.payMethod,
          notes: c.notes ?? null,
          communicationContactName: c.contact?.name ?? null,
          communicationPhone: c.contact?.phone ?? null,
          invoicingContactName: c.contact?.name ?? null,
          locations: { create: c.locations.map(l => ({ name: l.name, address: l.address })) },
        },
        include: { locations: true },
      })
      await prisma.client.update({
        where: { id: client.id },
        data: {
          communicationEmail: emailFor(client.id, 'contact', c.contact?.email ?? null),
          invoicingEmail: emailFor(client.id, 'billing', c.contact?.email ?? null),
        },
      })
      for (const l of c.locations) {
        const location = client.locations.find(x => x.name === l.name)!
        for (const s of l.schedules) {
          // The fields POST /api/schedules writes; its one-by-one visit loop
          // is replaced by the batched rebuild below.
          const schedule = await prisma.schedule.create({
            data: {
              locationId: location.id,
              subcontractorId: await cleanerId(s.cleaner),
              frequency: s.frequency,
              daysOfWeek: s.days ? JSON.stringify(s.days) : null,
              monthlyPattern: s.monthlyPattern ? JSON.stringify(s.monthlyPattern) : null,
              timeType: 'WINDOW',
              startWindowBegin: s.begin,
              startWindowEnd: s.end,
              defaultClientRate: s.clientRate,
              defaultSubcontractorRate: s.cleanerRate,
              clientPayType: s.clientPayType,
              subcontractorPayType: s.cleanerPayType,
              startDate: noon(s.start),
              cadenceAnchor: noon(s.start),
              endDate: s.endDate ? noon(s.endDate) : null,
              isActive: true,
            },
          })
          for (const a of s.addOns ?? []) {
            await prisma.addOnService.create({
              data: { scheduleId: schedule.id, description: a.description, clientRate: a.clientRate, subcontractorRate: a.cleanerRate, frequency: a.frequency, isRecurring: true },
            })
          }
          await regenerateJobsForSchedule(schedule.id, { effectiveDate: noon(s.start), rebuildDraftInvoicedJobs: true })
        }
      }
    }

    say('\n3. Renames and payment methods')
    for (const r of spec.renames) {
      const found = await prisma.client.findFirst({ where: { name: r.from } })
      say(`  - "${r.from}" -> "${r.to}": ${found ? 'rename' : 'not found (already renamed?)'}`)
      if (APPLY && found) await prisma.client.update({ where: { id: found.id }, data: { name: r.to } })
      // A location named after the client carries the same name and spelling.
      const locations = await prisma.location.findMany({ where: { name: r.from } })
      if (locations.length) say(`    and ${locations.length} location(s) with that name`)
      if (APPLY) for (const l of locations) await prisma.location.update({ where: { id: l.id }, data: { name: r.to } })
    }
    for (const p of spec.payMethods) {
      const found = await prisma.client.findFirst({ where: { name: { in: knownAs(p.client) } } })
      say(`  - ${p.client}: pays by ${p.payMethod}${found ? '' : ' (client not found!)'}`)
      if (APPLY && found) {
        await prisma.client.update({
          where: { id: found.id },
          data: { payMethod: p.payMethod, ...(p.note && !(found.notes ?? '').includes(p.note) ? { notes: [found.notes, p.note].filter(Boolean).join('\n') } : {}) },
        })
      }
    }

    say('\n4. Remove extras that no longer apply')
    // An extra with payment history can't be deleted (the payment would point
    // at nothing). It stays on the old interval as history, and the change in
    // step 5 does not carry it into the new one, so it stops being billed.
    const noCarryForward = new Set<string>()
    for (const a of spec.removeAddOns) {
      const addOns = await prisma.addOnService.findMany({
        where: { isRecurring: true, clientRate: a.clientRate, schedule: { location: { client: { name: { in: knownAs(a.client) } } } } },
      })
      say(`  - ${a.client} $${a.clientRate}: ${addOns.length} to remove`)
      for (const addOn of addOns) {
        const paid = await prisma.vendorPaymentLineItem.count({ where: { addOnServiceId: addOn.id } })
          + await prisma.subcontractorPaymentLineItem.count({ where: { addOnServiceId: addOn.id } })
        if (paid > 0) {
          say(`    "${addOn.description}" has payment history: kept on the old schedule, not carried forward`)
          noCarryForward.add(a.client)
          continue
        }
        if (APPLY) {
          const res = await deleteAddOn(req(undefined, 'DELETE'), { params: { id: addOn.id } })
          expect(res.status, `delete add-on ${addOn.id}`).toBeLessThan(300)
        }
      }
    }

    // Each change takes effect on its real date (Josh: "use the real start
    // date for each new price or schedule"). The app only changes a schedule
    // from today on, so for a past date the change route runs with its clock
    // set to that day: the same code, as of then.
    const asOf = async <T>(day: string, run: () => Promise<T>): Promise<T> => {
      if (day >= businessTodayKey()) return run()
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(`${day}T19:00:00.000Z`)) // noon in Los Angeles
      try { return await run() } finally { vi.useRealTimers() }
    }
    say('\n5. Changes going forward, each from its own date')
    for (const ch of spec.changes) {
      const [current] = await activeSchedules(ch.client, ch.location, { orLatest: true })
      const wanted = ch.effective ?? spec.changesEffective ?? spec.today
      // A plan already starting on this change's date, older than the current
      // one, means the change was made and later ones followed: never re-apply
      // it on top of the newer plan.
      const madeEarlier = await prisma.schedule.findFirst({
        where: {
          id: { not: current.id },
          startDate: { gte: new Date(`${wanted}T00:00:00.000Z`), lte: new Date(`${wanted}T23:59:59.999Z`) },
          location: { client: { name: { in: knownAs(ch.client) } }, ...(ch.location ? { name: ch.location } : {}) },
        },
      })
      if (madeEarlier) {
        say(`  - ${ch.client}${ch.location ? ` · ${ch.location}` : ''}: already changed from ${wanted} (later changes since), skipped`)
        continue
      }
      // A plan that starts after the change date can only change from its own
      // first day (the plans before it keep their terms): said, not hidden.
      const planStart = iso(current.startDate)
      const effective = wanted < planStart ? planStart : wanted
      if (effective !== wanted) say(`  ! ${ch.client}: its current plan starts ${planStart}, so the change applies from then, not ${wanted}`)
      const s = ch.set
      const body = {
        locationId: current.locationId,
        // A new rhythm (e.g. Fridays every other week -> 2nd and 4th Sundays)
        // is a change of the same client's plan, so it stays one series.
        frequency: (s.frequency as string) ?? current.frequency,
        daysOfWeek: 'days' in s ? (s.days ? JSON.stringify(s.days) : null) : current.daysOfWeek,
        monthlyPattern: 'monthlyPattern' in s ? (s.monthlyPattern ? JSON.stringify(s.monthlyPattern) : null) : current.monthlyPattern,
        customDates: current.customDates,
        startDate: effective,
        endDate: current.endDate ? iso(current.endDate) : null,
        defaultClientRate: (s.clientRate as number) ?? current.defaultClientRate,
        defaultSubcontractorRate: (s.cleanerRate as number) ?? current.defaultSubcontractorRate,
        // Flat to per clean (Sam Darring from October, Nov 6).
        clientPayType: (s.clientPayType as string) ?? current.clientPayType,
        subcontractorPayType: (s.cleanerPayType as string) ?? current.subcontractorPayType,
        subcontractorId: s.cleaner ? await cleanerId(s.cleaner as string) : current.subcontractorId,
        timeType: s.begin ? 'WINDOW' : current.timeType,
        startTime: s.begin ? null : current.startTime,
        startWindowBegin: (s.begin as string) ?? current.startWindowBegin,
        startWindowEnd: (s.end as string) ?? current.startWindowEnd,
        carryForwardRecurringAddOns: ch.carryAddOns !== false && !noCarryForward.has(ch.client),
      }
      const what = Object.entries(s).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : v}`).join(', ')
      // A run that stopped partway leaves some changes made: the current
      // interval then already has the new terms. (On a plan's own first day
      // the change updates it in place, so differing terms there are applied.)
      const days = (v: string | null) => JSON.stringify(v ? JSON.parse(v) : null)
      const same = days(body.daysOfWeek) === days(current.daysOfWeek)
        && body.frequency === current.frequency
        && days(body.monthlyPattern) === days(current.monthlyPattern)
        && body.defaultClientRate === current.defaultClientRate
        && body.defaultSubcontractorRate === current.defaultSubcontractorRate
        && body.subcontractorPayType === current.subcontractorPayType
        && body.clientPayType === current.clientPayType
        && body.subcontractorId === current.subcontractorId
        && body.startWindowBegin === current.startWindowBegin
        && body.startWindowEnd === current.startWindowEnd
      if (same && planStart === effective) {
        say(`  - ${ch.client}${ch.location ? ` · ${ch.location}` : ''}: already changed from ${effective}, skipped`)
        continue
      }
      // Only a running plan is changed; an ended or paused one only counts as done.
      if (current.endDate && current.endDate < noon(spec.today)) {
        throw new Error(`${ch.client}: its latest plan ended ${iso(current.endDate)} without this change`)
      }
      say(`  - ${ch.client}${ch.location ? ` · ${ch.location}` : ''} from ${effective}: ${what}`)
      if (!APPLY) continue
      const res = await asOf(effective, () => changeGoingForward(req(body), { params: { id: current.id } }))
      const json = await res.json()
      expect(res.status, `${ch.client}: ${JSON.stringify(json).slice(0, 300)}`).toBe(200)
      for (const a of ch.addOns ?? []) {
        await prisma.addOnService.create({
          data: { scheduleId: json.newSchedule.id, description: a.description, clientRate: a.clientRate, subcontractorRate: a.cleanerRate, frequency: a.frequency, isRecurring: true },
        })
        say(`    + extra: ${a.description} $${a.clientRate} a month`)
      }
    }

    say('\n6. Alternating weeks')
    for (const shift of spec.cadenceShifts) {
      const find = async () =>
        (await activeSchedules(shift.client, undefined, { orLatest: true })).find(x => x.defaultClientRate === shift.clientRate)
        // A plan at that price that has since ended (PINOK's $243 weeks before
        // its Sep 10 change): the latest one, which after a split is the new part.
        ?? await prisma.schedule.findFirst({
          where: { isActive: true, defaultClientRate: shift.clientRate, location: { client: { name: { in: knownAs(shift.client) } } } },
          include: { location: { include: { client: true } }, recurringAddOnServices: true },
          orderBy: { startDate: 'desc' },
        })
      let s = await find()
      if (!s) throw new Error(`${shift.client}: no schedule at $${shift.clientRate}`)
      if (iso(s.cadenceAnchor ?? s.startDate) === shift.anchor && (!shift.from || iso(s.startDate) >= shift.from)) {
        say(`  - ${shift.client} $${shift.clientRate}: already on the weeks of ${shift.anchor}`)
        continue
      }
      say(`  - ${shift.client} $${shift.clientRate}: week parity from ${shift.anchor} (was ${iso(s.cadenceAnchor ?? s.startDate)})`)
      // Re-anchoring part of a plan leaves its earlier months on the old weeks
      // while a later rebuild fills them on the new ones (doubles). So from a
      // date, the plan is split there on the same terms and only the new part
      // is re-anchored; the plan before keeps its weeks and its visits.
      if (shift.from && iso(s.startDate) < shift.from) {
        say(`    split at ${shift.from} on the same terms; before then the weeks stay as they were`)
        if (APPLY) {
          const body = {
            locationId: s.locationId, frequency: s.frequency, daysOfWeek: s.daysOfWeek, monthlyPattern: s.monthlyPattern,
            customDates: s.customDates, startDate: shift.from, endDate: s.endDate ? iso(s.endDate) : null,
            defaultClientRate: s.defaultClientRate, defaultSubcontractorRate: s.defaultSubcontractorRate,
            clientPayType: s.clientPayType, subcontractorPayType: s.subcontractorPayType, subcontractorId: s.subcontractorId,
            timeType: s.timeType, startTime: s.startTime, startWindowBegin: s.startWindowBegin, startWindowEnd: s.startWindowEnd,
            carryForwardRecurringAddOns: true,
          }
          const schedule = s
          const res = await asOf(shift.from, () => changeGoingForward(req(body), { params: { id: schedule.id } }))
          expect(res.status, `${shift.client} split: ${JSON.stringify(await res.clone().json()).slice(0, 200)}`).toBe(200)
          s = (await find())!
        }
      }
      const from = APPLY || !shift.from ? s.startDate : noon(shift.from)
      const visits = await prisma.job.findMany({
        where: { scheduleId: s.id, date: { gte: from } }, select: { id: true, date: true }, orderBy: { date: 'asc' },
      })
      // The pattern out to the last visit the app holds: browsing far months
      // creates visits years ahead, past the usual three-month horizon.
      const horizon = visits.length > 0 ? visits[visits.length - 1].date : noon(spec.today)
      const pattern = new Set(calculateScheduleDates({
        frequency: s.frequency, cadenceAnchor: noon(shift.anchor), startDate: s.startDate, endDate: s.endDate,
        daysOfWeek: s.daysOfWeek, monthlyPattern: s.monthlyPattern, customDates: s.customDates, excludedDates: s.excludedDates,
      }, horizon).map(d => d.getTime()))
      const offWeek = visits.filter(j => !pattern.has(j.date.getTime())).map(j => j.id)
      if (APPLY) await prisma.schedule.update({ where: { id: s.id }, data: { cadenceAnchor: noon(shift.anchor) } })
      await removeVisits({ id: { in: offWeek } }, `visits on the wrong weeks since ${iso(from)}`)
      if (APPLY) await regenerateJobsForSchedule(s.id, { rebuildDraftInvoicedJobs: true })
    }

    say('\n7. Clients that ended')
    for (const e of spec.ends) {
      // Marking the client inactive stops its schedules too, so a re-run finds
      // none running: the client being inactive already says it is done.
      const ended = e.deactivate ? await prisma.client.findFirst({ where: { name: { in: knownAs(e.client) }, isActive: false } }) : null
      if (ended) { say(`  - ${e.client}: ended and inactive already`); continue }
      const schedules = await activeSchedules(e.client, undefined, { orLatest: true })
      say(`  - ${e.client}: ends ${e.endDate} (${schedules.length} schedule(s))`)
      for (const s of schedules) {
        if (s.endDate && iso(s.endDate) <= e.endDate) { say(`    already ends ${iso(s.endDate)}`); continue }
        if (APPLY) {
          const res = await putSchedule(req({ endDate: e.endDate }, 'PUT'), { params: { id: s.id } })
          expect(res.status, `${e.client} end`).toBe(200)
        }
        // A clean after the end date never happened, past or future.
        await removeVisits({ scheduleId: s.id, date: { gt: noon(e.endDate) } }, `visits after ${e.endDate}`)
      }
      // Marked inactive in step 18, after the fill: an inactive client's
      // schedules are skipped by the fill and by the nightly completion.
    }

    say('\n8. Stopped (on request only)')
    for (const st of spec.stops) {
      const running = await prisma.schedule.count({ where: { isActive: true, location: { client: { name: { in: knownAs(st.client) } } } } })
      if (running === 0) { say(`  - ${st.client}: already stopped`); continue }
      const schedules = await activeSchedules(st.client)
      say(`  - ${st.client}: stop ${schedules.length} schedule(s); future visits go, the past stays`)
      if (APPLY) for (const s of schedules) {
        const res = await putSchedule(req({ isActive: false }, 'PUT'), { params: { id: s.id } })
        expect(res.status, `${st.client} stop`).toBe(200)
      }
    }

    say('\n9. Schedules that were never real')
    for (const r of spec.removeSchedules) {
      const schedules = await prisma.schedule.findMany({ where: { location: { name: r.location, client: { name: r.client } } } })
      say(`  - ${r.client} · ${r.location}: ${schedules.length} schedule(s)`)
      for (const s of schedules) {
        if (!APPLY) { await removeVisits({ scheduleId: s.id }, 'its visits'); continue }
        const res = await deleteSchedule(req(undefined, 'DELETE'), { params: { id: s.id } })
        if (res.status === 200) { say('    deleted with its visits'); continue }
        say(`    could not delete outright (${(await res.json()).error}); stopping it and removing its visits instead`)
        await putSchedule(req({ isActive: false }, 'PUT'), { params: { id: s.id } })
        await removeVisits({ scheduleId: s.id }, 'its visits')
      }
      // The place itself was never real either: once nothing runs there, it
      // goes with any loose visits left on it (a test visit at 1440 "Main off").
      const location = await prisma.location.findFirst({
        where: { name: r.location, client: { name: r.client } },
        include: { _count: { select: { schedules: true } } },
      })
      if (location && (location._count.schedules === 0 || !APPLY)) {
        await removeVisits({ locationId: location.id }, 'loose visits at the location')
        const left = await prisma.job.count({ where: { locationId: location.id } })
        say(`    location: ${left === 0 || !APPLY ? 'remove' : `kept (${left} visit(s) on sent or paid invoices)`}`)
        if (APPLY && left === 0) await prisma.location.delete({ where: { id: location.id } })
      }
    }

    say('\n10. Test vendors')
    for (const name of spec.deleteVendors) {
      const v = await prisma.vendor.findFirst({ where: { name } })
      if (!v) { say(`  - ${name}: not found`); continue }
      if (!APPLY) { say(`  - ${name}: delete`); continue }
      const res = await deleteVendor(req(undefined, 'DELETE'), { params: Promise.resolve({ id: v.id }) })
      say(`  - ${name}: ${res.status === 200 ? 'deleted' : `kept (${JSON.stringify(await res.json())})`}`)
    }

    // Through the nightly job's horizon (this month and the next two), not
    // only to today: a change applied "as of" August builds visits about three
    // months ahead of August, so those schedules stopped at Oct 31, and the
    // practice copy has no nightly job to carry them on (Josh, Oct 27: no
    // November visits for All Souls or 1440).
    const now = businessNow()
    const horizon = new Date(Date.UTC(now.getFullYear(), now.getMonth() + 3, 0, 12))
    say(`\n11. Fill in visits from ${spec.historyFrom} to ${iso(horizon)}`)
    if (APPLY) {
      const summary = await ensureJobsForDateRange({ startDate: noon(spec.historyFrom), endDate: horizon })
      say(`    created ${summary.createdCount}, repaired ${summary.repairedCount}`)
    }

    // After the fill, so the past visits these touch exist. Through the jobs
    // route, which records each one-off change so schedule edits keep it.
    say('\n12. Single visits')
    for (const v of spec.visitEdits ?? []) {
      const visit = await prisma.job.findFirst({
        where: {
          date: noon(v.date),
          location: { client: { name: { in: knownAs(v.client) } }, ...(v.location ? { name: v.location } : {}) },
        },
      })
      const label = `${v.client}${v.location ? ` · ${v.location}` : ''} ${v.date}`
      if (!visit) { say(`  - ${label}: no visit that day`); continue }
      if (v.remove) { await removeVisits({ id: visit.id }, label); continue }
      const body = {
        ...(v.skip ? { status: 'CANCELLED' } : {}),
        ...(v.moveTo ? { date: v.moveTo } : {}),
        // Moved to a day still to come, it has not happened yet, whatever it
        // was marked on its old day (SRU's Oct 8, done, moved to Oct 30).
        ...(v.moveTo && v.moveTo >= businessTodayKey() && visit.status === 'COMPLETED' ? { status: 'SCHEDULED' } : {}),
        ...(v.note ? { notes: [visit.notes, v.note].filter(Boolean).join('\n') } : {}),
        ...(v.set?.cleaner ? { subcontractorId: await cleanerId(v.set.cleaner) } : {}),
        ...(v.set?.clientRate !== undefined ? { clientRate: v.set.clientRate } : {}),
        ...(v.set?.cleanerRate !== undefined ? { subcontractorRate: v.set.cleanerRate } : {}),
        // An arrival window for this one visit (Hyena Nov 4: 12:30 to 1 PM).
        ...(v.set?.begin ? { startTime: null, startWindowBegin: v.set.begin, startWindowEnd: v.set.end ?? null } : {}),
      }
      if (v.skip && visit.status === 'CANCELLED') { say(`  - ${label}: already skipped`); continue }
      if (v.note && !v.skip && !v.moveTo && !v.set && (visit.notes ?? '').includes(v.note)) { say(`  - ${label}: already noted`); continue }
      if (Object.keys(body).length > 0) {
        say(`  - ${label}: ${v.skip ? 'skip' : v.moveTo ? `move to ${v.moveTo}` : JSON.stringify(v.set ?? { note: v.note })}`)
        if (APPLY) {
          const res = await putJob(req(body, 'PUT'), { params: Promise.resolve({ id: visit.id }) })
          expect(res.status, `${label}: ${JSON.stringify(await res.clone().json()).slice(0, 200)}`).toBe(200)
        }
      }
      if (v.addOn) {
        const there = await prisma.addOnService.findFirst({ where: { jobId: visit.id, description: v.addOn.description } })
        if (there) { say(`  - ${label}: extra ${v.addOn.description} already there`); continue }
        say(`  - ${label}: extra ${v.addOn.description} $${v.addOn.clientRate} (cleaner $${v.addOn.cleanerRate})`)
        if (APPLY) {
          await prisma.addOnService.create({
            data: { jobId: visit.id, description: v.addOn.description, clientRate: v.addOn.clientRate, subcontractorRate: v.addOn.cleanerRate, isRecurring: false },
          })
        }
      }
    }

    say('\n13. One-time jobs')
    for (const o of spec.oneOffs ?? []) {
      const location = await prisma.location.findFirst({
        where: { client: { name: { in: knownAs(o.client) } }, ...(o.location ? { name: o.location } : {}) },
      })
      const label = `${o.client} ${o.date} $${o.clientRate}`
      if (!location) { if (APPLY) throw new Error(`${label}: no such client/location`); say(`  - ${label}: add (client added in this run)`); continue }
      const exists = await prisma.job.findFirst({ where: { locationId: location.id, date: noon(o.date), scheduleId: null, clientRate: o.clientRate } })
      if (exists) { say(`  - ${label}: already there`); continue }
      const vendor = o.vendor ? await prisma.vendor.findFirst({ where: { name: o.vendor } }) : null
      if (o.vendor && !vendor) throw new Error(`${label}: no vendor called "${o.vendor}"`)
      say(`  - ${label}: add (${o.vendor ?? o.cleaner} $${o.cleanerRate})`)
      if (!APPLY) continue
      const res = await createJob(req({
        locationId: location.id,
        date: o.date,
        ...(vendor ? { vendorId: vendor.id } : { subcontractorId: await cleanerId(o.cleaner!) }),
        ...(o.begin ? { startWindowBegin: o.begin, startWindowEnd: o.end ?? null } : {}),
        clientRate: o.clientRate,
        subcontractorRate: o.cleanerRate,
        notes: o.notes ?? null,
        isTrial: o.isTrial ?? false,
      }))
      expect(res.status, `${label}: ${JSON.stringify(await res.clone().json()).slice(0, 200)}`).toBeLessThan(300)
    }

    say('\n14. Pauses')
    for (const pa of spec.pauses ?? []) {
      const [current] = await activeSchedules(pa.client, undefined, { orLatest: true })
      if (current.pauseFrom) { say(`  - ${pa.client}: already paused from ${iso(current.pauseFrom)}`); continue }
      say(`  - ${pa.client}: pause from ${pa.from}${pa.to ? ` to ${pa.to}` : ' until restarted'}`)
      if (!APPLY) continue
      const res = await asOf(pa.from, () => pauseSchedule(req({ pauseFrom: pa.from, pauseTo: pa.to ?? null, indefinite: !pa.to }), { params: { id: current.id } }))
      expect(res.status, `${pa.client} pause: ${JSON.stringify(await res.clone().json()).slice(0, 200)}`).toBe(200)
    }

    say('\n15. Client notes')
    for (const n of spec.clientNotes ?? []) {
      const found = await prisma.client.findFirst({ where: { name: { in: knownAs(n.client) } } })
      if (!found) { say(`  - ${n.client}: not found${APPLY ? '' : ' (added in this run?)'}`); continue }
      if ((found.notes ?? '').includes(n.note)) { say(`  - ${n.client}: already noted`); continue }
      say(`  - ${n.client}: ${n.note}`)
      if (APPLY) await prisma.client.update({ where: { id: found.id }, data: { notes: [found.notes, n.note].filter(Boolean).join('\n') } })
    }

    say('\n16. Trial visits')
    for (const t of spec.trialVisits ?? []) {
      const where = {
        location: { client: { name: { in: knownAs(t.client) } } },
        date: { gte: noon(t.from), lte: noon(t.to) },
        isTrial: false,
      }
      const count = await prisma.job.count({ where })
      say(`  - ${t.client} ${t.from} to ${t.to}: ${count} visit(s) to mark as trial`)
      if (APPLY && count > 0) await prisma.job.updateMany({ where, data: { isTrial: true, ...(t.note ? { trialNotes: t.note } : {}) } })
    }

    say('\n17. Addresses')
    for (const a of spec.addresses ?? []) {
      const loc = await prisma.location.findFirst({ where: { name: a.location, client: { name: { in: knownAs(a.client) } } } })
      if (!loc) { say(`  - ${a.client} · ${a.location}: not found`); continue }
      if (loc.address === a.address) { say(`  - ${a.client} · ${a.location}: already ${a.address}`); continue }
      say(`  - ${a.client} · ${a.location}: ${loc.address} -> ${a.address}`)
      if (APPLY) await prisma.location.update({ where: { id: loc.id }, data: { address: a.address } })
    }

    // Last, because "Cancel client" stops the client's schedules, and the fill
    // (step 11) and the nightly completion skip stopped schedules. Done first
    // here, the shifted visits were never made and the past ones stayed
    // "scheduled", so CrossFit's Oct 7 and 21 and Sam Darring's Oct 11 were
    // missing from October (Nov 6). Their cleans up to the end date happened,
    // so they are marked done first, as the nightly job would have while the
    // client was active.
    say('\n18. Clients that are over: marked inactive')
    for (const e of spec.ends.filter(x => x.deactivate)) {
      const client = await prisma.client.findFirst({ where: { name: { in: knownAs(e.client) } } })
      if (!client) throw new Error(`${e.client}: not found`)
      if (!client.isActive) { say(`  - ${e.client}: inactive already`); continue }
      const lastDone = [businessTodayKey(), e.endDate].sort()[0] // the earlier of today and the end date
      const done = { location: { clientId: client.id }, status: 'SCHEDULED', date: { lte: noon(lastDone), lt: noon(businessTodayKey()) } }
      say(`  - ${e.client}: ${await prisma.job.count({ where: done })} clean(s) to ${lastDone} marked done; client marked inactive`)
      if (APPLY) {
        await prisma.job.updateMany({ where: done, data: { status: 'COMPLETED' } })
        const res = await putClient(req({ isActive: false }, 'PUT'), { params: { id: client.id } })
        expect(res.status, `${e.client} inactive`).toBe(200)
      }
    }

    say('\nDone.')
  })
})
