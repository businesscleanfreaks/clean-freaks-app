/**
 * Break and pause money for whole screens at once (lib/pause-money.ts), so
 * the Dashboard, Clients list, profile, invoice and every pay screen take the
 * same numbers.
 *
 * One query finds the flat-rate pauses touching the months asked for; when
 * there are none (the usual case) that is all it costs.
 */
import { prisma } from './db'
import { flatBillingGroups, intervalForPeriod } from './flat-rate-groups'
import { pauseKindOf } from './pause'
import { pauseMonthEffect, type PauseMoneyInterval } from './pause-money'
import { flatMonthPay } from './payment-obligations'
import { flatPayGroups } from './pay-groups'

export interface PauseMonth {
  /** "yyyy-MM" */
  key: string
  start: Date
  end: Date
}

export interface PauseMoney {
  /** "<clientId>:<yyyy-MM>" → taken off the client's month and off its cleaner cost. */
  byClient: Map<string, { clientCredit: number; cleanerReduction: number; billedWithoutVisits: number }>
  /** "<pay group>:<yyyy-MM>" → taken off a flat-paid cleaner's month (lib/pay-groups.ts keys); substitutes' cleans included. */
  byPayGroup: Map<string, number>
  /** "<locationId>:<yyyy-MM>" → the same reductions, for screens that group pay by location. */
  byLocation: Map<string, number>
}

const noon = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12))

/** The month framing every screen uses, from a "yyyy-MM" key. */
export function pauseMonth(key: string): PauseMonth {
  const [y, m] = key.split('-').map(Number)
  return { key, start: new Date(Date.UTC(y, m - 1, 1, 12)), end: new Date(Date.UTC(y, m, 0, 12)) }
}

const SELECT = {
  id: true, locationId: true, startDate: true, endDate: true, cadenceAnchor: true, isActive: true,
  frequency: true, daysOfWeek: true, monthlyPattern: true, customDates: true,
  defaultClientRate: true, defaultSubcontractorRate: true, clientPayType: true, subcontractorPayType: true,
  pauseFrom: true, pauseTo: true, pauseKind: true, pauseBilling: true, pauseCreditMode: true,
  pauseCreditAmount: true, pauseCleanerMode: true, pauseCleanerAmount: true,
  location: { select: { clientId: true } },
  recurringAddOnServices: { where: { isRecurring: true }, select: { clientRate: true } },
} as const

type Scope = { clientIds?: readonly string[]; locationIds?: readonly string[] }

/** Break and pause money, plus the usual cleaner's cut for cleans a substitute covered. */
export async function pauseMoneyFor(months: readonly PauseMonth[], scope: Scope = {}): Promise<PauseMoney> {
  const out = await breakMoneyFor(months, scope)
  await addSubstituteCuts(out, months, scope)
  return out
}

/**
 * Josh's substitute rule on a flat-paid service: each clean someone else
 * covered comes off the usual cleaner's month, by their share (the month over
 * the month's cleans) or by the amount set on that clean. The substitute is
 * paid per clean (lib/cleaner-pay.ts isFlatSubstitute). Costs one query.
 */
async function addSubstituteCuts(out: PauseMoney, months: readonly PauseMonth[], scope: Scope) {
  if (months.length === 0) return
  const first = months.reduce((a, m) => (m.start < a ? m.start : a), months[0].start)
  const last = months.reduce((a, m) => (m.end > a ? m.end : a), months[0].end)
  const visits = await prisma.job.findMany({
    where: {
      ...(scope.clientIds ? { location: { clientId: { in: [...scope.clientIds] } } } : {}),
      ...(scope.locationIds ? { locationId: { in: [...scope.locationIds] } } : {}),
      date: { gte: noon(first), lte: noon(last) },
      status: { not: 'CANCELLED' },
      schedule: { subcontractorPayType: 'FLAT_RATE' },
    },
    select: {
      scheduleId: true, locationId: true, date: true, status: true, subcontractorId: true, subcontractorRate: true,
      usualCleanerCut: true, schedule: { select: { subcontractorId: true } }, location: { select: { clientId: true } },
    },
  })
  const covered = (v: (typeof visits)[number]) =>
    !!v.subcontractorId && !!v.schedule?.subcontractorId && v.subcontractorId !== v.schedule.subcontractorId
  const subs = visits.filter(covered)
  if (subs.length === 0) return
  const groupOf = await flatPayGroups([...new Set(subs.map(v => v.locationId))])
  const monthOf = (d: Date) => months.find(m => d >= m.start && d <= m.end)?.key

  const done = new Set<string>()
  for (const sub of subs) {
    const group = sub.scheduleId ? groupOf.get(sub.scheduleId) : undefined
    const month = monthOf(sub.date)
    if (!group || !month || done.has(`${group}:${month}`)) continue
    done.add(`${group}:${month}`)
    const cleans = visits.filter(v => v.scheduleId && groupOf.get(v.scheduleId) === group && monthOf(v.date) === month)
    const share = flatMonthPay(cleans.filter(v => !covered(v))) / cleans.length
    const cut = Math.round(cleans.filter(covered).reduce((sum, v) => sum + (v.usualCleanerCut ?? share), 0) * 100) / 100
    if (cut <= 0) continue
    const k = `${group}:${month}`
    out.byPayGroup.set(k, (out.byPayGroup.get(k) ?? 0) + cut)
    const atLocation = `${sub.locationId}:${month}`
    out.byLocation.set(atLocation, (out.byLocation.get(atLocation) ?? 0) + cut)
    const atClient = `${sub.location.clientId}:${month}`
    const cur = out.byClient.get(atClient) ?? { clientCredit: 0, cleanerReduction: 0, billedWithoutVisits: 0 }
    out.byClient.set(atClient, { ...cur, cleanerReduction: cur.cleanerReduction + cut })
  }
}

async function breakMoneyFor(months: readonly PauseMonth[], scope: Scope): Promise<PauseMoney> {
  const out: PauseMoney = { byClient: new Map(), byPayGroup: new Map(), byLocation: new Map() }
  if (months.length === 0) return out
  const first = months.reduce((a, m) => (m.start < a ? m.start : a), months[0].start)
  const last = months.reduce((a, m) => (m.end > a ? m.end : a), months[0].end)
  const where = {
    ...(scope.clientIds ? { location: { clientId: { in: [...scope.clientIds] } } } : {}),
    ...(scope.locationIds ? { locationId: { in: [...scope.locationIds] } } : {}),
  }

  const pausedHere = await prisma.schedule.findMany({
    where: {
      ...where,
      pauseFrom: { not: null, lte: last },
      OR: [{ pauseTo: null }, { pauseTo: { gte: first } }],
      AND: [{ OR: [{ clientPayType: 'FLAT_RATE' }, { subcontractorPayType: 'FLAT_RATE' }] }],
    },
    select: { locationId: true },
  })
  if (pausedHere.length === 0) return out
  const locationIds = [...new Set(pausedHere.map(s => s.locationId))]

  const schedules = await prisma.schedule.findMany({
    where: { locationId: { in: locationIds }, OR: [{ clientPayType: 'FLAT_RATE' }, { subcontractorPayType: 'FLAT_RATE' }] },
    select: SELECT,
  })
  // Visits in the months, to know a month a break covered whole (no visits) from one it cut short.
  const visits = await prisma.job.findMany({
    where: { scheduleId: { in: schedules.map(s => s.id) }, date: { gte: noon(first), lte: noon(last) }, status: { not: 'CANCELLED' } },
    select: { scheduleId: true, date: true },
  })

  type Row = (typeof schedules)[number]
  const asInterval = (s: Row): PauseMoneyInterval => ({ ...s })
  const addClient = (clientId: string, month: string, patch: Partial<{ clientCredit: number; cleanerReduction: number; billedWithoutVisits: number }>) => {
    const k = `${clientId}:${month}`
    const cur = out.byClient.get(k) ?? { clientCredit: 0, cleanerReduction: 0, billedWithoutVisits: 0 }
    out.byClient.set(k, {
      clientCredit: cur.clientCredit + (patch.clientCredit ?? 0),
      cleanerReduction: cur.cleanerReduction + (patch.cleanerReduction ?? 0),
      billedWithoutVisits: cur.billedWithoutVisits + (patch.billedWithoutVisits ?? 0),
    })
  }

  for (const locationId of locationIds) {
    const here = schedules.filter(s => s.locationId === locationId)
    const clientId = here[0]?.location.clientId
    if (!clientId) continue

    // The client side, grouped as invoices group flat billing (active
    // schedules, as the invoice reads them).
    const billed = here.filter(s => s.clientPayType === 'FLAT_RATE' && s.isActive)
    for (const [, group] of groupsOf(billed)) {
      const ids = new Set(group.map(s => s.id))
      for (const m of months) {
        const effect = pauseMonthEffect(group.map(asInterval), m.start, m.end)
        if (effect.clientCredit > 0) addClient(clientId, m.key, { clientCredit: effect.clientCredit })
        // A month a break covered whole has no visits, yet the invoice bills
        // it as chosen; the screens built from visits add it the same way.
        const hasVisits = visits.some(v => v.scheduleId && ids.has(v.scheduleId) && v.date >= m.start && v.date <= m.end)
        const breakCovers = group.some(s => pauseKindOf(s) === 'BREAK' && s.pauseFrom! <= m.end && (!s.pauseTo || s.pauseTo >= m.start))
        if (!hasVisits && breakCovers) {
          const terms = intervalForPeriod(group, m.start, m.end)
          const month = terms.defaultClientRate + terms.recurringAddOnServices.reduce((sum, a) => sum + a.clientRate, 0)
          addClient(clientId, m.key, { billedWithoutVisits: month })
        }
      }
    }

    // The cleaner side, grouped as pay groups flat pay (lib/pay-groups.ts).
    const paid = here.filter(s => s.subcontractorPayType === 'FLAT_RATE')
    for (const [groupId, group] of groupsOf(paid)) {
      for (const m of months) {
        const effect = pauseMonthEffect(group.map(asInterval), m.start, m.end)
        if (effect.cleanerReduction <= 0) continue
        out.byPayGroup.set(`${groupId}:${m.key}`, effect.cleanerReduction)
        const atLocation = `${locationId}:${m.key}`
        out.byLocation.set(atLocation, (out.byLocation.get(atLocation) ?? 0) + effect.cleanerReduction)
        addClient(clientId, m.key, { cleanerReduction: effect.cleanerReduction })
      }
    }
  }
  return out

  /** The services at a location, by group id, as lib/flat-rate-groups joins intervals. */
  function groupsOf(list: Row[]): [string, Row[]][] {
    const byGroup = new Map<string, Row[]>()
    flatBillingGroups(list).forEach((groupId, scheduleId) => {
      const s = list.find(x => x.id === scheduleId)
      if (s) byGroup.set(groupId, [...(byGroup.get(groupId) ?? []), s])
    })
    return [...byGroup.entries()]
  }
}
