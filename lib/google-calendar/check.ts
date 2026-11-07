/**
 * The Google Calendar check, server side (business rules 27 and 28).
 *
 * Reads the calendar through its secret iCal address (stored encrypted on the
 * business settings row), compares a month of it with the app's visits, and
 * returns what disagrees. It never writes to the app's visits or to Google.
 */
import type { Prisma } from '@prisma/client'
import { prisma } from '../db'
import { decryptSecret, encryptSecret } from '../crypto'
import { calendarEvents } from './ics'
import { compareSchedules, groupFindings, groupText, findingText, type FindingGroup, type UnplacedTitle } from './compare'

const SINGLETON_ID = 'singleton'

export class CalendarCheckError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
    this.name = 'CalendarCheckError'
  }
}

/** A Google Calendar secret iCal address, and nothing else. */
export function isGoogleIcsAddress(url: string): boolean {
  try {
    const u = new URL(url.trim())
    return u.protocol === 'https:' && u.hostname === 'calendar.google.com' && u.pathname.startsWith('/calendar/ical/') && u.pathname.endsWith('.ics')
  } catch {
    return false
  }
}

async function settingsRow() {
  return prisma.businessSettings.findUnique({
    where: { id: SINGLETON_ID },
    select: { googleCalendarIcsUrl: true, googleCalendarAliases: true },
  })
}

export async function calendarAddress(): Promise<string | null> {
  const row = await settingsRow()
  return decryptSecret(row?.googleCalendarIcsUrl) || null
}

export async function saveCalendarAddress(url: string | null): Promise<void> {
  if (url && !isGoogleIcsAddress(url)) {
    throw new CalendarCheckError('That is not a Google Calendar secret address. It starts with https://calendar.google.com/calendar/ical/ and ends with .ics.')
  }
  const value = url ? encryptSecret(url.trim()) : null
  await prisma.businessSettings.upsert({
    where: { id: SINGLETON_ID },
    update: { googleCalendarIcsUrl: value },
    create: { id: SINGLETON_ID, googleCalendarIcsUrl: value },
  })
}

export async function calendarAliases(): Promise<Record<string, string>> {
  const row = await settingsRow()
  const raw = row?.googleCalendarAliases
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, string>) : {}
}

/** Tell the app which place a title is (or forget it, with null). */
export async function saveAlias(key: string, locationId: string | null): Promise<Record<string, string>> {
  const aliases = { ...(await calendarAliases()) }
  if (locationId) {
    const exists = await prisma.location.findUnique({ where: { id: locationId }, select: { id: true } })
    if (!exists) throw new CalendarCheckError('That place no longer exists.', 404)
    aliases[key] = locationId
  } else {
    delete aliases[key]
  }
  await prisma.businessSettings.upsert({
    where: { id: SINGLETON_ID },
    update: { googleCalendarAliases: aliases as unknown as Prisma.InputJsonValue },
    create: { id: SINGLETON_ID, googleCalendarAliases: aliases as unknown as Prisma.InputJsonValue },
  })
  return aliases
}

// The calendar is read at most once a minute per server, so opening the page
// twice does not fetch it twice.
let cached: { url: string; at: number; text: string } | null = null
const CACHE_MS = 60_000

async function fetchCalendar(url: string, fetcher: typeof fetch): Promise<{ text: string; fetchedAt: Date }> {
  if (cached && cached.url === url && Date.now() - cached.at < CACHE_MS) return { text: cached.text, fetchedAt: new Date(cached.at) }
  let res: Response
  try {
    res = await fetcher(url, { signal: AbortSignal.timeout(15_000), cache: 'no-store' })
  } catch {
    throw new CalendarCheckError("Google Calendar didn't answer. Try again in a minute.", 502)
  }
  if (res.status === 404 || res.status === 403) {
    throw new CalendarCheckError('Google Calendar refused the address. It may have been reset: paste the new secret address.', 502)
  }
  if (!res.ok) throw new CalendarCheckError(`Google Calendar answered ${res.status}. Try again in a minute.`, 502)
  const text = await res.text()
  if (!text.includes('BEGIN:VCALENDAR')) throw new CalendarCheckError("That address didn't return a calendar.", 502)
  cached = { url, at: Date.now(), text }
  return { text, fetchedAt: new Date() }
}

/** For tests: forget the cached calendar. */
export function forgetCachedCalendar() {
  cached = null
}

export interface CheckGroup extends FindingGroup {
  text: string
  /** One line per day, for showing the source of each (rule 28). */
  lines: { day: string; text: string; jobId: string | null; googleTitle: string | null }[]
}

export interface CheckResult {
  month: string
  fetchedAt: string
  events: number
  matchedEvents: number
  checkedVisits: number
  groups: CheckGroup[]
  unplaced: UnplacedTitle[]
  places: { locationId: string; label: string }[]
}

/** Check one month ("yyyy-MM"). */
export async function checkMonth(month: string, fetcher: typeof fetch = fetch): Promise<CheckResult> {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new CalendarCheckError('Pick a month.')
  const url = await calendarAddress()
  if (!url) throw new CalendarCheckError('Add the Google Calendar secret address first.', 409)
  const [y, m] = month.split('-').map(Number)
  const from = `${month}-01`
  const to = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`

  const [{ text, fetchedAt }, locations, jobs, aliases] = await Promise.all([
    fetchCalendar(url, fetcher),
    prisma.location.findMany({ select: { id: true, name: true, clientId: true, client: { select: { name: true } } } }),
    prisma.job.findMany({
      where: { date: { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T23:59:59.999Z`) } },
      select: { id: true, locationId: true, date: true, status: true, startTime: true, startWindowBegin: true, startWindowEnd: true },
    }),
    calendarAliases(),
  ])

  const events = calendarEvents(text, from, to)
  const places = locations.map(l => ({ locationId: l.id, clientId: l.clientId, clientName: l.client.name, locationName: l.name }))
  const visits = jobs.map(j => ({
    id: j.id,
    locationId: j.locationId,
    day: j.date.toISOString().slice(0, 10),
    start: j.startTime || j.startWindowBegin || null,
    windowEnd: j.startTime ? null : j.startWindowEnd,
    cancelled: j.status === 'CANCELLED',
  }))
  const result = compareSchedules(events, visits, places, aliases)

  return {
    month,
    fetchedAt: fetchedAt.toISOString(),
    events: events.length,
    matchedEvents: result.matchedEvents,
    checkedVisits: result.checkedVisits,
    groups: groupFindings(result.findings).map(g => ({
      ...g,
      text: groupText(g),
      lines: g.findings.map(f => ({ day: f.appDay ?? f.googleDay ?? '', text: findingText(f), jobId: f.jobId, googleTitle: f.googleTitle })),
    })),
    unplaced: result.unplaced,
    places: places
      .map(p => ({ locationId: p.locationId, label: p.clientName === p.locationName ? p.clientName : `${p.clientName}, ${p.locationName}` }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  }
}
