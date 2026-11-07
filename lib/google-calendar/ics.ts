/**
 * Josh's Google Calendar, read from its secret iCal address, as dated events
 * in Los Angeles time (business rule 27: compare, never overwrite).
 *
 * The calendar repeats most cleans (weekly, every two or three weeks, monthly
 * on the 2nd Friday), changes single occurrences (RECURRENCE-ID), skips some
 * (EXDATE), and mixes Los Angeles, Tijuana, UTC and floating times. ical.js
 * expands all of that; this turns each occurrence into a calendar day and a
 * wall-clock time in Los Angeles.
 *
 * Pure apart from the parser: no network, no database.
 */
import ICAL from 'ical.js'

export interface CalendarEvent {
  /** The event's UID plus the occurrence's original start: stable, for linking back. */
  id: string
  title: string
  /** "yyyy-MM-dd" in Los Angeles. */
  day: string
  /** "HH:mm" in Los Angeles; null for an all-day event. */
  start: string | null
  end: string | null
  /** Marked cancelled in Google Calendar (status or a "CANCELLED" title). */
  cancelled: boolean
}

const LA = 'America/Los_Angeles'
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: LA, year: 'numeric', month: '2-digit', day: '2-digit' })
const timeFmt = new Intl.DateTimeFormat('en-GB', { timeZone: LA, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const pad = (n: number) => String(n).padStart(2, '0')

/** A start or end as Los Angeles day and time. Floating times are already Los Angeles wall clock. */
function laParts(t: ICAL.Time): { day: string; time: string | null } {
  if (t.isDate) return { day: `${t.year}-${pad(t.month)}-${pad(t.day)}`, time: null }
  const floating = !t.zone || t.zone === ICAL.Timezone.localTimezone
  if (floating) return { day: `${t.year}-${pad(t.month)}-${pad(t.day)}`, time: `${pad(t.hour)}:${pad(t.minute)}` }
  const at = t.toJSDate()
  return { day: dayFmt.format(at), time: timeFmt.format(at) }
}

function isCancelled(event: ICAL.Event): boolean {
  const status = String(event.component.getFirstPropertyValue('status') ?? '').toUpperCase()
  return status === 'CANCELLED' || /^\s*cancel+ed\b/i.test(event.summary ?? '')
}

/**
 * Every occurrence that starts between `fromDay` and `toDay` (inclusive,
 * "yyyy-MM-dd" in Los Angeles).
 */
export function calendarEvents(icsText: string, fromDay: string, toDay: string): CalendarEvent[] {
  const root = new ICAL.Component(ICAL.parse(icsText))
  for (const vtz of root.getAllSubcomponents('vtimezone')) {
    const tz = new ICAL.Timezone(vtz)
    if (!ICAL.TimezoneService.has(tz.tzid)) ICAL.TimezoneService.register(tz)
  }

  const masters = new Map<string, ICAL.Event>()
  const exceptions: ICAL.Event[] = []
  for (const v of root.getAllSubcomponents('vevent')) {
    const event = new ICAL.Event(v)
    if (event.isRecurrenceException()) exceptions.push(event)
    else masters.set(event.uid, event)
  }
  const orphans: ICAL.Event[] = []
  for (const ex of exceptions) {
    const master = masters.get(ex.uid)
    if (master) master.relateException(ex)
    else orphans.push(ex)
  }

  // A day before and after, so time zones never push an edge occurrence out.
  const lo = ICAL.Time.fromDateString(fromDay)
  lo.adjust(-1, 0, 0, 0)
  const hi = ICAL.Time.fromDateString(toDay)
  hi.adjust(2, 0, 0, 0)

  const out: CalendarEvent[] = []
  const push = (item: ICAL.Event, start: ICAL.Time, end: ICAL.Time | null, key: string) => {
    const s = laParts(start)
    if (s.day < fromDay || s.day > toDay) return
    const e = end ? laParts(end) : null
    out.push({
      id: `${item.uid}|${key}`,
      title: (item.summary ?? '').trim(),
      day: s.day,
      start: s.time,
      end: e?.time ?? null,
      cancelled: isCancelled(item),
    })
  }

  for (const event of [...masters.values(), ...orphans]) {
    if (!event.isRecurring()) {
      if (event.startDate.compare(lo) >= 0 && event.startDate.compare(hi) <= 0) {
        push(event, event.startDate, event.endDate, event.startDate.toString())
      }
      continue
    }
    const it = event.iterator()
    for (let guard = 0; guard < 5000; guard++) {
      const next = it.next()
      if (!next || next.compare(hi) > 0) break
      if (next.compare(lo) < 0) continue
      const occ = event.getOccurrenceDetails(next)
      push(occ.item, occ.startDate, occ.endDate, occ.recurrenceId.toString())
    }
  }

  return out.sort((a, b) => a.day.localeCompare(b.day) || (a.start ?? '').localeCompare(b.start ?? ''))
}
