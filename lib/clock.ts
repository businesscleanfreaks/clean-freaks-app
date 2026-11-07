/**
 * Clock times on a visit ("HH:mm", Los Angeles wall clock) and late-night
 * cleans (checklist 1).
 *
 * A visit is dated by the day it starts: a clean starting 11 PM on Oct 31 is
 * an October visit on the calendar, the invoice and the cleaner's pay. A
 * window may run past midnight (PINOK: Wednesday 8:30 PM to Thursday 8:30 AM):
 * an end earlier than the start is the next morning. A START after midnight
 * is the morning of the visit's date, which is usually not what was meant for
 * a night clean, so the forms warn about it.
 *
 * Pure.
 */

export const minutesOf = (time: string | null | undefined): number | null => {
  if (!time) return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? h * 60 + min : null
}

/** "8:30 PM" */
export function clock12(time: string | null | undefined): string {
  const total = minutesOf(time)
  if (total === null) return time ?? ''
  const h = Math.floor(total / 60)
  const m = total % 60
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** A window whose end is earlier than its start ends the next day. */
export function isOvernight(begin: string | null | undefined, end: string | null | undefined): boolean {
  const b = minutesOf(begin)
  const e = minutesOf(end)
  return b !== null && e !== null && e < b
}

/** "8:30 PM to 8:30 AM the next day" */
export function windowLabel(begin: string | null | undefined, end: string | null | undefined): string {
  if (!begin && !end) return ''
  if (!end || end === begin) return clock12(begin ?? end)
  return `${clock12(begin)} to ${clock12(end)}${isOvernight(begin, end) ? ' the next day' : ''}`
}

/**
 * Where a visit sits on its day's timeline, in minutes from midnight. An
 * overnight window runs to the end of the start day there; it used to be
 * drawn as a one-hour block, as if the end were a mistake.
 */
export function dayTimeline(start: string | null | undefined, end: string | null | undefined): { start: number; end: number } | null {
  const s = minutesOf(start)
  if (s === null) return null
  const e = minutesOf(end)
  if (e === null || e === s) return { start: s, end: Math.min(s + 60, 24 * 60) }
  if (e < s) return { start: s, end: 24 * 60 }
  return { start: s, end: e }
}

/** Starts from midnight to before 5 AM get the warning. */
const AFTER_MIDNIGHT_UNTIL = 5 * 60

/**
 * The warning for a start time after midnight, or null. `dayLabel` names the
 * visit's day when the form knows it ("Sat, Oct 31").
 */
export function afterMidnightWarning(start: string | null | undefined, dayLabel?: string): string | null {
  const s = minutesOf(start)
  if (s === null || s >= AFTER_MIDNIGHT_UNTIL) return null
  const on = dayLabel ? ` on ${dayLabel}` : ''
  return `Starts at ${clock12(start)}, after midnight: this clean is${on} in the early morning. ` +
    `If it is the night before, put it on the day before at a late time instead, so it counts on the day it starts.`
}

/** The time choices for a select, every 15 minutes, plus any time already saved that is off the list. */
export function timeChoices(...keep: Array<string | null | undefined>): Array<{ value: string; label: string }> {
  const values = new Set<string>()
  for (let t = 0; t < 24 * 60; t += 15) {
    values.add(`${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`)
  }
  for (const k of keep) if (k && minutesOf(k) !== null) values.add(k.length === 4 ? `0${k}` : k)
  return [...values].sort().map(value => ({ value, label: clock12(value) }))
}
