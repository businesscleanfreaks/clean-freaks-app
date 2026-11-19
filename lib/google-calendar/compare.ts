/**
 * The app's visits against Google Calendar (business rule 27): every
 * disagreement is listed for Isabel with where it came from (rule 28), and
 * nothing is changed on either side.
 *
 * Google event titles name the place and the cleaner: "Dordick Law Beverly
 * Hills: Maggie", "Para Performance Gym Cleaning - Maggie", sometimes with a
 * "CANCELLED - " in front. The place part is matched to a client location by
 * the words the names share; a title that matches no place, or more than one
 * equally, is listed so it can be assigned once (aliases), and is then
 * matched by that.
 *
 * Pure.
 */
import type { CalendarEvent } from './ics'

export interface AppPlace {
  locationId: string
  clientId: string
  clientName: string
  locationName: string
}

export interface AppVisit {
  id: string
  locationId: string
  /** "yyyy-MM-dd" */
  day: string
  /** "HH:mm" or null */
  start: string | null
  /** The end of an arrival window, "HH:mm"; a Google start inside the window agrees. */
  windowEnd?: string | null
  cancelled: boolean
}

export type FindingKind =
  | 'moved'
  | 'time'
  | 'google_only'
  | 'app_only'
  | 'cancelled_in_google'
  | 'skipped_in_app'

export interface Finding {
  kind: FindingKind
  locationId: string
  clientId: string
  clientName: string
  locationName: string
  appDay: string | null
  appTime: string | null
  jobId: string | null
  googleDay: string | null
  googleTime: string | null
  googleTitle: string | null
  eventId: string | null
}

export interface UnplacedTitle {
  /** The place part of the title, as compared ("dordick law dtla"). */
  key: string
  title: string
  days: string[]
  /** Every event with this title, each listed (Josh, Nov 18: "so nothing can hide there"). */
  events: { day: string; start: string | null }[]
  /** Places it matched equally, when more than one. */
  candidates: string[]
}

export interface CompareResult {
  findings: Finding[]
  unplaced: UnplacedTitle[]
  matchedEvents: number
  checkedVisits: number
}

// ── Titles ──────────────────────────────────────────────────────────────────

const STOP = new Set([
  'the', 'a', 'an', 'and', 'of', 'at', 'clean', 'cleaning', 'office', 'inc', 'llc', 'co', 'corp',
  'corporation', 'company', 'residential', 'residence', 'home', 'full', 'facility', 'extra', 'weekly',
  'post', 'event', 'deep', 'monthly', 'biweekly', 'service', 'services', 'hq',
])

export function normalise(s: string): string {
  return s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ')
}

const ABBREVIATIONS: Record<string, string> = {
  st: 'street', ave: 'avenue', blvd: 'boulevard', rd: 'road', dr: 'drive', ln: 'lane', pl: 'place', ste: 'suite', bldg: 'building',
  // "Everybody Gym (LB)" is the Long Beach location.
  lb: 'long beach',
}
const words = (s: string) =>
  normalise(s).split(' ').flatMap(w => (ABBREVIATIONS[w] ?? w).split(' ')).filter(w => w && !STOP.has(w))
/** The words run together: "Wake Point" and "Wakepoint" are the same place. */
const squashed = (s: string) => words(s).join('')

/**
 * "CANCELLED - Burbank Dance Academy: Lina" → place "Burbank Dance Academy",
 * cancelled. "SKIP - Lure Digital: Maggie" is a skipped clean, read the same.
 */
export function titlePlace(title: string): { place: string; cancelled: boolean } {
  let t = title.trim()
  const cancelled = /^\s*(cancel+ed|skip(ped)?)\b/i.test(t)
  t = t.replace(/^\s*(cancel+ed|skip(ped)?)\s*[-:–]?\s*/i, '')
  const colon = t.lastIndexOf(':')
  if (colon > 0) t = t.slice(0, colon)
  else {
    const dash = t.lastIndexOf(' - ')
    if (dash > 0) t = t.slice(0, dash)
  }
  return { place: t.trim(), cancelled }
}

/** The key aliases are stored under: the place part, normalised. */
export const placeKey = (title: string) => normalise(titlePlace(title).place)

function dice(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const sb = new Set(b)
  const shared = new Set(a.filter(w => sb.has(w))).size
  return (2 * shared) / (new Set(a).size + sb.size)
}

/**
 * The place a title means: an alias when one was set, otherwise the one
 * place whose client or location name shares clearly the most words.
 */
export function placeFor(
  title: string,
  places: readonly AppPlace[],
  aliases: Readonly<Record<string, string>>,
): { place: AppPlace | null; candidates: AppPlace[] } {
  const key = placeKey(title)
  const aliased = aliases[key]
  if (aliased) {
    const p = places.find(x => x.locationId === aliased)
    if (p) return { place: p, candidates: [] }
  }
  const mine = words(titlePlace(title).place)
  const mineSquashed = squashed(titlePlace(title).place)
  const joined = (name: string) => {
    const other = squashed(name)
    return mineSquashed.length >= 5 && other === mineSquashed ? 0.95 : 0
  }
  const scored = places
    .map(p => ({ p, score: Math.max(
      dice(mine, words(p.locationName)), dice(mine, words(p.clientName)), dice(mine, words(`${p.clientName} ${p.locationName}`)),
      joined(p.locationName), joined(p.clientName),
    ) }))
    .filter(x => x.score >= 0.5)
    .sort((a, b) => b.score - a.score)
  if (scored.length === 0) return { place: null, candidates: [] }
  const best = scored[0]
  const ties = scored.filter(x => best.score - x.score < 0.1)
  if (ties.length > 1) return { place: null, candidates: ties.map(x => x.p) }
  return { place: best.p, candidates: [] }
}

// ── Comparing ───────────────────────────────────────────────────────────────

const minutes = (t: string | null) => {
  if (!t) return null
  const [h, m] = t.split(':').map(Number)
  return h * 60 + m
}
/**
 * A Google start agrees with the app's time when it is within half an hour
 * of the app's start, or inside the app's arrival window. An overnight window
 * (PINOK, 8:30 PM to 8:30 AM) agrees with a start that evening; an early
 * morning start on the same date is the morning before, so it does not.
 */
function startsAgree(v: AppVisit, googleStart: string | null): boolean {
  const a = minutes(v.start)
  const g = minutes(googleStart)
  if (a === null || g === null) return true
  const end = minutes(v.windowEnd ?? null)
  if (end !== null && end !== a) {
    if (end > a) return g >= a - TIME_TOLERANCE && g <= end
    return g >= a - TIME_TOLERANCE
  }
  return Math.abs(a - g) <= TIME_TOLERANCE
}

const dayNumber = (day: string) => Math.round(new Date(`${day}T12:00:00Z`).getTime() / 86_400_000)

/** Starts further apart than this are a different time. */
const TIME_TOLERANCE = 30
/** A visit and an event this many days apart, at one place, are the same clean moved. */
const MOVE_WINDOW = 3

export function compareSchedules(
  events: readonly CalendarEvent[],
  visits: readonly AppVisit[],
  places: readonly AppPlace[],
  aliases: Readonly<Record<string, string>> = {},
): CompareResult {
  const byLocation = new Map(places.map(p => [p.locationId, p]))
  const findings: Finding[] = []
  const unplaced = new Map<string, UnplacedTitle>()

  type G = { event: CalendarEvent; place: AppPlace; cancelled: boolean }
  const google: G[] = []
  for (const event of events) {
    const { place, candidates } = placeFor(event.title, places, aliases)
    if (!place) {
      const key = placeKey(event.title)
      const u = unplaced.get(key) ?? { key, title: event.title, days: [], events: [], candidates: candidates.map(c => `${c.clientName}, ${c.locationName}`) }
      if (!u.days.includes(event.day)) u.days.push(event.day)
      u.events.push({ day: event.day, start: event.start })
      unplaced.set(key, u)
      continue
    }
    google.push({ event, place, cancelled: event.cancelled || titlePlace(event.title).cancelled })
  }

  const finding = (kind: FindingKind, place: AppPlace, v: AppVisit | null, g: CalendarEvent | null): Finding => ({
    kind,
    locationId: place.locationId,
    clientId: place.clientId,
    clientName: place.clientName,
    locationName: place.locationName,
    appDay: v?.day ?? null,
    appTime: v?.start ?? null,
    jobId: v?.id ?? null,
    googleDay: g?.day ?? null,
    googleTime: g?.start ?? null,
    googleTitle: g?.title ?? null,
    eventId: g?.id ?? null,
  })

  // Only places Google Calendar has events for are compared: a place with no
  // events at all is a naming question (listed as unplaced), not dozens of
  // "missing" visits.
  const comparedPlaces = new Set(google.map(g => g.place.locationId))
  const appVisits = visits.filter(v => comparedPlaces.has(v.locationId))

  for (const locationId of comparedPlaces) {
    const place = byLocation.get(locationId)!
    const gHere = google.filter(g => g.place.locationId === locationId)
    // A place Google Calendar only has one-time events for this month (an
    // extra clean, a deep clean) is compared on those events alone: its
    // regular visits aren't on the calendar under that name, so they aren't
    // reported as missing. InfoCheck Suite 205's two extra cleans, matched to
    // InfoCheck, would otherwise have listed its 20 daily visits as "only in
    // the app" (the 710 building is one Google event, Josh, Nov 19).
    const oneTimeOnly = gHere.every(g => g.event.recurring === false)
    const nearEvent = (v: AppVisit) => gHere.some(g => Math.abs(dayNumber(v.day) - dayNumber(g.event.day)) <= MOVE_WINDOW)
    const live = gHere.filter(g => !g.cancelled).map(g => g.event)
    const vHere = appVisits.filter(v => v.locationId === locationId && (!oneTimeOnly || nearEvent(v)))
    const scheduled = vHere.filter(v => !v.cancelled)

    // Cancelled in Google, still on in the app, and the other way round.
    // Each is reported once, not again as "only in" one side.
    const reported = new Set<string>()
    for (const g of gHere.filter(x => x.cancelled)) {
      const v = scheduled.find(x => x.day === g.event.day && !reported.has(x.id))
      if (v && !live.some(e => e.day === g.event.day)) {
        reported.add(v.id)
        findings.push(finding('cancelled_in_google', place, v, g.event))
      }
    }
    for (const v of vHere.filter(x => x.cancelled)) {
      const e = live.find(x => x.day === v.day)
      if (e && !scheduled.some(x => x.day === v.day)) findings.push(finding('skipped_in_app', place, v, e))
    }

    // Same day: pair in time order, and compare the starts.
    const leftG: CalendarEvent[] = []
    const leftV: AppVisit[] = []
    const days = new Set([...live.map(e => e.day), ...scheduled.map(v => v.day)])
    for (const day of days) {
      const es = live.filter(e => e.day === day).sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))
      const vs = scheduled.filter(v => v.day === day).sort((a, b) => (a.start ?? '').localeCompare(b.start ?? ''))
      const n = Math.min(es.length, vs.length)
      for (let i = 0; i < n; i++) {
        if (!startsAgree(vs[i], es[i].start)) findings.push(finding('time', place, vs[i], es[i]))
      }
      leftG.push(...es.slice(n))
      leftV.push(...vs.slice(n).filter(v => !reported.has(v.id) && !vHere.some(x => x.cancelled && x.day === v.day)))
    }

    // Left over on different days, close together: the same clean, moved.
    const usedV = new Set<string>()
    for (const e of leftG) {
      const near = leftV
        .filter(v => !usedV.has(v.id) && Math.abs(dayNumber(v.day) - dayNumber(e.day)) <= MOVE_WINDOW)
        .sort((a, b) => Math.abs(dayNumber(a.day) - dayNumber(e.day)) - Math.abs(dayNumber(b.day) - dayNumber(e.day)))[0]
      if (near) {
        usedV.add(near.id)
        findings.push(finding('moved', place, near, e))
      } else if (!vHere.some(x => x.cancelled && x.day === e.day)) {
        findings.push(finding('google_only', place, null, e))
      }
    }
    if (!oneTimeOnly) for (const v of leftV) if (!usedV.has(v.id)) findings.push(finding('app_only', place, v, null))
  }

  const order = (f: Finding) => f.appDay ?? f.googleDay ?? ''
  findings.sort((a, b) => order(a).localeCompare(order(b)) || a.clientName.localeCompare(b.clientName))
  return {
    findings,
    unplaced: [...unplaced.values()].sort((a, b) => a.title.localeCompare(b.title)),
    matchedEvents: google.length,
    checkedVisits: appVisits.length,
  }
}

const shortDay = (day: string) =>
  new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' })
const clock = (t: string | null) => {
  if (!t) return ''
  const [h, m] = t.split(':').map(Number)
  return ` at ${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** What Isabel reads for a finding (rule 27's wording). */
export function findingText(f: Finding): string {
  switch (f.kind) {
    case 'moved': return `The app says ${shortDay(f.appDay!)}, but Google Calendar says ${shortDay(f.googleDay!)}.`
    case 'time': return `On ${shortDay(f.appDay!)} the app says${clock(f.appTime)}, but Google Calendar says${clock(f.googleTime)}.`
    case 'google_only': return `Google Calendar has a clean on ${shortDay(f.googleDay!)}${clock(f.googleTime)}; the app doesn't.`
    case 'app_only': return `The app has a clean on ${shortDay(f.appDay!)}${clock(f.appTime)}; Google Calendar doesn't.`
    case 'cancelled_in_google': return `Cancelled in Google Calendar on ${shortDay(f.googleDay!)}, still scheduled in the app.`
    case 'skipped_in_app': return `Skipped in the app on ${shortDay(f.appDay!)}, still on Google Calendar.`
  }
}

export interface FindingGroup {
  kind: FindingKind
  locationId: string
  clientId: string
  clientName: string
  locationName: string
  /** For a time difference: what each side says, the same on every day listed. */
  appTime: string | null
  googleTime: string | null
  googleTitle: string | null
  findings: Finding[]
}

/**
 * Findings grouped for reading: the same time difference at one place on
 * many days is one line with its days; everything else stays one line each.
 */
export function groupFindings(findings: readonly Finding[]): FindingGroup[] {
  const groups = new Map<string, FindingGroup>()
  for (const f of findings) {
    const key = f.kind === 'time'
      ? `time|${f.locationId}|${f.appTime}|${f.googleTime}`
      : `${f.kind}|${f.locationId}|${f.jobId ?? ''}|${f.eventId ?? ''}`
    const g = groups.get(key) ?? {
      kind: f.kind, locationId: f.locationId, clientId: f.clientId, clientName: f.clientName, locationName: f.locationName,
      appTime: f.kind === 'time' ? f.appTime : null, googleTime: f.kind === 'time' ? f.googleTime : null, googleTitle: f.googleTitle, findings: [],
    }
    g.findings.push(f)
    groups.set(key, g)
  }
  const first = (g: FindingGroup) => g.findings[0].appDay ?? g.findings[0].googleDay ?? ''
  return [...groups.values()].sort((a, b) => a.clientName.localeCompare(b.clientName) || a.locationName.localeCompare(b.locationName) || first(a).localeCompare(first(b)))
}

/** A grouped time difference, in words. */
export function groupText(g: FindingGroup): string {
  if (g.kind !== 'time' || g.findings.length === 1) return findingText(g.findings[0])
  const days = g.findings.map(f => f.appDay!).sort()
  return `The app says${clock(g.appTime)}, but Google Calendar says${clock(g.googleTime)}, on ${days.length} days (${shortDay(days[0])} to ${shortDay(days[days.length - 1])}).`
}
