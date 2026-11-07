import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'test-user', email: 'test@example.com', name: 'Test' }),
}))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { GET as checkRoute } from '@/app/api/calendar-check/route'
import { GET as getSettings, PUT as putSettings } from '@/app/api/calendar-check/settings/route'
import { PUT as putAlias } from '@/app/api/calendar-check/aliases/route'
import { forgetCachedCalendar } from '@/lib/google-calendar/check'
import { SAMPLE_ICS } from '../fixtures/google-calendar'

/**
 * Week 2, item 7: the Google Calendar check through its routes (business
 * rules 27 and 28). Google Calendar is the made-up export in the fixture.
 */

const ADDRESS = 'https://calendar.google.com/calendar/ical/test%40group.calendar.google.com/private-abc123/basic.ics'
const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)
const put = (b: unknown) => new Request('http://test', { method: 'PUT', body: JSON.stringify(b) })
const fetchCalendar = vi.fn(async () => new Response(SAMPLE_ICS, { status: 200 }))

beforeEach(async () => {
  await resetDb()
  // The settings row outlives resetDb: start each test with no address and no titles assigned.
  await prisma.businessSettings.deleteMany()
  forgetCachedCalendar()
  fetchCalendar.mockClear()
  vi.stubGlobal('fetch', fetchCalendar)
})
afterEach(() => vi.unstubAllGlobals())
afterAll(async () => {
  await prisma.$disconnect()
})

async function place(clientName: string, locationName = clientName) {
  const client = await prisma.client.findFirst({ where: { name: clientName } })
    ?? await prisma.client.create({ data: { name: clientName, billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  return prisma.location.create({ data: { clientId: client.id, name: locationName, address: '1 Main St' } })
}
const visit = (locationId: string, day: string, start: string, status = 'SCHEDULED') =>
  prisma.job.create({ data: { locationId, date: noon(day), startTime: start, clientRate: 100, subcontractorRate: 60, status } })

async function check(month = '2026-11') {
  const res = await checkRoute(new Request(`http://test/api/calendar-check?month=${month}`))
  return { status: res.status, body: await res.json() }
}

describe('the secret address', () => {
  it('only a Google Calendar iCal address is accepted', async () => {
    const res = await putSettings(put({ icsUrl: 'https://example.com/calendar.ics' }))
    expect(res.status).toBe(400)
  })

  it('is saved encrypted and never sent back', async () => {
    expect((await putSettings(put({ icsUrl: ADDRESS }))).status).toBe(200)
    const row = await prisma.businessSettings.findUnique({ where: { id: 'singleton' } })
    expect(row?.googleCalendarIcsUrl?.startsWith('v1:')).toBe(true)
    expect(row?.googleCalendarIcsUrl).not.toContain('private-abc123')
    const body = await (await getSettings()).json()
    expect(body).toEqual({ configured: true })
  })

  it('without it, the check asks for it', async () => {
    const r = await check()
    expect(r.status).toBe(409)
    expect(r.body.error).toBe('Add the Google Calendar secret address first.')
  })
})

describe('checking a month', () => {
  it('lists what disagrees, with its source, and changes nothing', async () => {
    await putSettings(put({ icsUrl: ADDRESS }))
    const bh = await place('Dordick Law Corporation', 'Dordick Law Corporation (Beverly Hills)')
    await place('Dordick Law Corporation', 'Dordick Law Corporation DTLA')
    const suites = await place('The Suites Spot')
    await visit(bh.id, '2026-11-02', '19:00')
    await visit(bh.id, '2026-11-09', '19:00') // Google moved it to Tue Nov 10
    await visit(bh.id, '2026-11-11', '19:00')
    await visit(suites.id, '2026-11-04', '09:00') // Google says 6:30 AM
    const before = await prisma.job.findMany({ orderBy: { id: 'asc' } })

    const r = await check()
    expect(r.status).toBe(200)
    expect(fetchCalendar).toHaveBeenCalledWith(ADDRESS, expect.anything())
    const texts = r.body.groups.map((g: { locationName: string; text: string; googleTitle: string }) => `${g.locationName}: ${g.text} [${g.googleTitle}]`)
    expect(texts).toContain('Dordick Law Corporation (Beverly Hills): The app says Mon, Nov 9, but Google Calendar says Tue, Nov 10. [Dordick Law Beverly Hills: Maggie]')
    expect(texts).toContain('The Suites Spot: On Wed, Nov 4 the app says at 9:00 AM, but Google Calendar says at 6:30 AM. [The Suites Spot: Lina]')
    // Smash Dink, Burbank and Willowcrest are not clients here: their events can't be placed.
    expect(r.body.unplaced.map((u: { title: string }) => u.title).sort()).toEqual([
      'CANCELLED - Burbank Dance Academy: Lina', 'Smash Dink: Lina', 'Willowcrest School: Celeste Cleaning Co.',
    ])

    // Read only: no visit was added, removed or changed.
    expect(await prisma.job.findMany({ orderBy: { id: 'asc' } })).toEqual(before)
  })

  it('a title assigned to a place is checked against it from then on', async () => {
    await putSettings(put({ icsUrl: ADDRESS }))
    const smash = await place('Smash Dink Pickleball Club', 'Main court')
    // Placed by the title Isabel assigned, whatever the names share.
    await putAlias(put({ key: 'smash dink', locationId: smash.id }))
    forgetCachedCalendar()
    const r = await check()
    expect(r.body.unplaced.map((u: { title: string }) => u.title)).not.toContain('Smash Dink: Lina')
    expect(r.body.groups.some((g: { locationId: string; kind: string }) => g.locationId === smash.id && g.kind === 'google_only')).toBe(true)
  })

  it('a reset address is reported plainly', async () => {
    await putSettings(put({ icsUrl: ADDRESS }))
    fetchCalendar.mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
    const r = await check()
    expect(r.status).toBe(502)
    expect(r.body.error).toMatch(/may have been reset/)
  })
})
