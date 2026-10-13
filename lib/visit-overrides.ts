/**
 * One-off changes to a single visit, and how schedule edits respect them.
 *
 * A recurring visit starts as a copy of its schedule: the day from the
 * pattern, and the schedule's cleaner, time and rates. Someone can then change
 * that one visit: move it, put a substitute on it, give it its own price. The
 * visit records WHICH of those facts it now holds on its own (`Job.overrides`).
 *
 * Every schedule edit used to delete the future visits and rebuild them from
 * the pattern, so those one-off changes vanished on the next save, pause or
 * change going forward (audit CF-03). Now a rebuild keeps visits with one-off
 * changes, and only the facts nobody changed by hand follow the schedule. A
 * rate change going forward still reaches a visit that only has a substitute,
 * but not one with its own price.
 *
 * Pure: no database, so the routes and the rebuild share one set of rules.
 */

export const VISIT_OVERRIDES = ["date", "time", "cleaner", "clientRate", "cleanerRate"] as const
export type VisitOverride = (typeof VISIT_OVERRIDES)[number]

export const isVisitOverride = (value: string): value is VisitOverride =>
  (VISIT_OVERRIDES as readonly string[]).includes(value)

/** The schedule-driven facts of one visit. */
export interface VisitFacts {
  date: Date
  startTime: string | null
  startWindowBegin: string | null
  startWindowEnd: string | null
  subcontractorId: string | null
  vendorId: string | null
  clientRate: number
  subcontractorRate: number
}

/** What the schedule says a visit should be. */
export interface ScheduleDefaults {
  subcontractorId: string | null
  timeType: string
  startTime: string | null
  startWindowBegin: string | null
  startWindowEnd: string | null
  defaultClientRate: number
  defaultSubcontractorRate: number
}

/** The schedule's time, as a visit stores it. */
export function scheduleTime(schedule: ScheduleDefaults) {
  const specific = schedule.timeType === "SPECIFIC"
  return {
    startTime: specific ? schedule.startTime : null,
    startWindowBegin: specific ? null : schedule.startWindowBegin,
    startWindowEnd: specific ? null : schedule.startWindowEnd,
  }
}

const sameTime = (a: Pick<VisitFacts, "startTime" | "startWindowBegin" | "startWindowEnd">, b: typeof a) =>
  (a.startTime ?? null) === (b.startTime ?? null) &&
  (a.startWindowBegin ?? null) === (b.startWindowBegin ?? null) &&
  (a.startWindowEnd ?? null) === (b.startWindowEnd ?? null)

const sameMoney = (a: number, b: number) => Math.abs(a - b) < 0.005

/**
 * The overrides a visit carries after someone edits it on its own.
 *
 * A fact that changed becomes an override, unless it now matches the schedule
 * again (a price put back to normal follows the schedule again). A fact that
 * did not change keeps whatever state it had. A move is always kept: the
 * original day is excluded from the pattern, so there is no "back to normal".
 */
export function overridesAfterEdit(
  current: readonly string[],
  before: VisitFacts,
  after: VisitFacts,
  schedule: ScheduleDefaults,
): VisitOverride[] {
  const next = new Set(current.filter(isVisitOverride))
  const set = (field: VisitOverride, on: boolean) => (on ? next.add(field) : next.delete(field))

  if (after.date.getTime() !== before.date.getTime()) set("date", true)

  if (!sameTime(after, before)) set("time", !sameTime(after, scheduleTime(schedule)))

  const workerChanged = after.subcontractorId !== before.subcontractorId || after.vendorId !== before.vendorId
  if (workerChanged) {
    set("cleaner", !(after.vendorId === null && after.subcontractorId === schedule.subcontractorId))
  }

  if (!sameMoney(after.clientRate, before.clientRate)) {
    set("clientRate", !sameMoney(after.clientRate, schedule.defaultClientRate))
  }
  if (!sameMoney(after.subcontractorRate, before.subcontractorRate)) {
    set("cleanerRate", !sameMoney(after.subcontractorRate, schedule.defaultSubcontractorRate))
  }

  return VISIT_OVERRIDES.filter(field => next.has(field))
}

/**
 * What a schedule edit writes onto an existing visit: the schedule's values
 * for every fact the visit has not changed on its own. Empty when the visit
 * overrides everything.
 */
export function followSchedule(overrides: readonly string[], schedule: ScheduleDefaults) {
  const own = new Set(overrides)
  const data: {
    subcontractorId?: string | null
    vendorId?: null
    clientRate?: number
    subcontractorRate?: number
    startTime?: string | null
    startWindowBegin?: string | null
    startWindowEnd?: string | null
  } = {}
  if (!own.has("cleaner")) {
    data.subcontractorId = schedule.subcontractorId
    data.vendorId = null
  }
  if (!own.has("clientRate")) data.clientRate = schedule.defaultClientRate
  if (!own.has("cleanerRate")) data.subcontractorRate = schedule.defaultSubcontractorRate
  if (!own.has("time")) Object.assign(data, scheduleTime(schedule))
  return data
}

/** What shows a visit was changed on its own, beyond its overrides. */
export interface OneOffSignals {
  overrides: readonly string[]
  notes: string | null
  _count: { addOnServices: number; consumables: number; invoiceReceipts: number }
}

/**
 * Whether someone changed this visit on its own: one of its schedule facts, a
 * note, an add-on, supplies or a cleaner's receipt. Such a visit is kept by a
 * schedule edit instead of being rebuilt from the pattern.
 */
export function hasOneOffChange(visit: OneOffSignals): boolean {
  return (
    visit.overrides.length > 0 ||
    Boolean(visit.notes?.trim()) ||
    visit._count.addOnServices > 0 ||
    visit._count.consumables > 0 ||
    visit._count.invoiceReceipts > 0
  )
}

/** The relation counts `hasOneOffChange` reads, for a Prisma select. */
export const ONE_OFF_COUNTS = { select: { addOnServices: true, consumables: true, invoiceReceipts: true } } as const

/** Stable key for grouping visits that follow the schedule the same way. */
export const overridesKey = (overrides: readonly string[]) =>
  VISIT_OVERRIDES.filter(field => overrides.includes(field)).join(",")
