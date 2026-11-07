/**
 * Which week an every-two-weeks (or every-N-weeks) client is on, and whether
 * two services at one place land on the same day.
 *
 * Every-N-weeks cleans run on the weeks counted from the series' first clean
 * (its cadence anchor). Picking a start date was the only way to choose that
 * week, and the form did not say which week it gave: start on a Wednesday
 * with Monday cleans and the first clean was the Monday after next. CrossFit
 * Montrose's regular and deeper cleans alternate, so each has to be on the
 * other's off week; put both on the same week and they land together.
 *
 * The form offers the first clean of each possible week (firstCleanOptions)
 * and warns when the dates meet another service's (sameDayClashes).
 *
 * Pure. Dates are "yyyy-MM-dd" calendar days.
 */
import { calculateScheduleDates, weekIntervalOf, type ScheduleDateParams } from './schedule-dates'

const DAY = 86_400_000
const noon = (key: string) => new Date(`${key}T12:00:00.000Z`)
const keyOf = (d: Date) => d.toISOString().slice(0, 10)
const addDays = (key: string, n: number) => keyOf(new Date(noon(key).getTime() + n * DAY))
/** Sunday of the week, the week the app counts in. */
const weekOf = (key: string) => addDays(key, -noon(key).getUTCDay())

export interface FirstCleanOption {
  /** The first clean of the series if this week is picked; it becomes the start date. */
  date: string
  /** Sunday of that week. */
  weekOf: string
}

/**
 * The first clean of each week an every-N-weeks schedule could be on, from
 * `fromKey` on: N options, one per week of the cycle. Empty for weekly,
 * monthly and custom schedules, or before any day is picked.
 */
export function firstCleanOptions(frequency: string, days: readonly number[], fromKey: string): FirstCleanOption[] {
  const every = weekIntervalOf(frequency)
  if (!every || every < 2 || days.length === 0) return []
  const out: FirstCleanOption[] = []
  const firstWeek = weekOf(fromKey)
  // One more week than the cycle, in case none of the days is left this week.
  for (let k = 0; k <= every && out.length < every; k++) {
    const sunday = addDays(firstWeek, 7 * k)
    const first = [...days]
      .sort((a, b) => a - b)
      .map(d => addDays(sunday, d))
      .find(day => day >= fromKey)
    if (first) out.push({ date: first, weekOf: sunday })
  }
  return out
}

/** Which of the options a series counted from `anchorKey` is on (index), or -1. */
export function currentOption(options: readonly FirstCleanOption[], frequency: string, anchorKey: string): number {
  const every = weekIntervalOf(frequency)
  if (!every) return -1
  const anchorWeek = noon(weekOf(anchorKey)).getTime()
  return options.findIndex(o => {
    const weeks = Math.round((noon(o.weekOf).getTime() - anchorWeek) / (7 * DAY))
    return ((weeks % every) + every) % every === 0
  })
}

/** The next few cleans of a series, for the form to show what was picked. */
export function nextCleans(params: ScheduleDateParams, fromKey: string, count = 4): string[] {
  const until = noon(addDays(fromKey, 7 * 7 * Math.max(1, weekIntervalOf(params.frequency) ?? 1)))
  return calculateScheduleDates(params, until)
    .map(keyOf)
    .filter(d => d >= fromKey)
    .slice(0, count)
}

export interface OtherService {
  label: string
  params: ScheduleDateParams
}

export interface SameDayClash {
  label: string
  dates: string[]
}

/**
 * The days, over the next `months` months, on which this schedule and another
 * service at the same place both have a clean. One entry per other service.
 */
export function sameDayClashes(
  candidate: ScheduleDateParams,
  others: readonly OtherService[],
  fromKey: string,
  months = 6,
): SameDayClash[] {
  const until = new Date(noon(fromKey).getTime())
  until.setUTCMonth(until.getUTCMonth() + months)
  const mine = new Set(calculateScheduleDates(candidate, until).map(keyOf).filter(d => d >= fromKey))
  if (mine.size === 0) return []
  const out: SameDayClash[] = []
  for (const other of others) {
    const dates = calculateScheduleDates(other.params, until).map(keyOf).filter(d => d >= fromKey && mine.has(d))
    if (dates.length > 0) out.push({ label: other.label, dates })
  }
  return out
}

/** "Nov 9, Nov 23 and 10 more" */
export function clashDays(dates: readonly string[], shown = 2): string {
  const day = (k: string) => noon(k).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
  const head = dates.slice(0, shown).map(day).join(', ')
  const rest = dates.length - shown
  return rest > 0 ? `${head} and ${rest} more` : head
}

/**
 * The series' weeks after an edit. Picked on purpose (cadenceAnchor), they are
 * the pick. A schedule that has not started yet, given a new start date, is
 * on the weeks of its new first clean; its weeks used to stay counted from
 * the old start, so an every-two-weeks client moved a week later kept the
 * old weeks. A schedule already running keeps its weeks.
 */
export function anchorAfterEdit(
  existing: { startDate: Date; cadenceAnchor: Date | null },
  updates: { startDate?: Date | string | null; cadenceAnchor?: Date | string | null },
  todayKey: string,
): Date | string | null {
  if (updates.cadenceAnchor) return updates.cadenceAnchor
  const startKey = keyOf(existing.startDate)
  const anchorIsStart = !existing.cadenceAnchor || keyOf(existing.cadenceAnchor) === startKey
  if (updates.startDate && startKey > todayKey && anchorIsStart) return updates.startDate
  return existing.cadenceAnchor
}
