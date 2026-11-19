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
  /** An occurrence of a repeating Google event; false for a one-time event. */
  recurring?: boolean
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

  // Each repeating event gets only its OWN changed occurrences. Built the
  // plain way, ical.js hands every series every changed occurrence in the
  // whole calendar, matched by date and time alone: a change to Bad Ladder's
  // 9:00 AM clean on Oct 2 replaced OG Slimes' 9:00 AM clean that day, and a
  // change to Bel-Air Dry Cleaners at 6 PM on Nov 13 took Libertas and All
  // Souls off that evening (Josh, Nov 18: false "missing" alerts whenever two
  // cleans start at the same time). An empty list stops that; strict mode
  // refuses any change from another event.
  //
  // One UID can also carry more than one series: Google splits a repeating
  // event when it is changed "this and following" (Libertas: Aug 31 to Sep 3,
  // then from Sep 4). Each keeps its occurrences.
  const masters = new Map<string, ICAL.Event[]>()
  const exceptions: ICAL.Event[] = []
  for (const v of root.getAllSubcomponents('vevent')) {
    const event = new ICAL.Event(v, { strictExceptions: true, exceptions: [] })
    if (event.isRecurrenceException()) exceptions.push(event)
    else masters.set(event.uid, [...(masters.get(event.uid) ?? []), event])
  }
  const orphans: ICAL.Event[] = []
  for (const ex of exceptions) {
    const own = masters.get(ex.uid)
    if (own) for (const master of own) master.relateException(ex)
    else orphans.push(ex)
  }

  // Occurrences are looked for a month either side, and kept by the day they
  // actually happen (push, below). A clean moved in Google Calendar keeps its
  // original date as its id: looked for only around the days asked for, one
  // moved from Nov 30 to Dec 2 was in neither November's check nor December's.
  // The margin also covers time zones pushing an edge occurrence out.
  const lo = ICAL.Time.fromDateString(fromDay)
  lo.adjust(-31, 0, 0, 0)
  const hi = ICAL.Time.fromDateString(toDay)
  hi.adjust(32, 0, 0, 0)

  const out: CalendarEvent[] = []
  const push = (item: ICAL.Event, start: ICAL.Time, end: ICAL.Time | null, key: string, recurring: boolean) => {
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
      recurring,
    })
  }

  for (const event of [...[...masters.values()].flat(), ...orphans]) {
    if (!event.isRecurring()) {
      if (event.startDate.compare(lo) >= 0 && event.startDate.compare(hi) <= 0) {
        push(event, event.startDate, event.endDate, event.startDate.toString(), false)
      }
      continue
    }
    const it = event.iterator()
    for (let guard = 0; guard < 5000; guard++) {
      const next = it.next()
      if (!next || next.compare(hi) > 0) break
      if (next.compare(lo) < 0) continue
      const occ = event.getOccurrenceDetails(next)
      push(occ.item, occ.startDate, occ.endDate, occ.recurrenceId.toString(), true)
    }
  }

  return out.sort((a, b) => a.day.localeCompare(b.day) || (a.start ?? '').localeCompare(b.start ?? ''))
}
