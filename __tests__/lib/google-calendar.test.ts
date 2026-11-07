import { describe, it, expect } from 'vitest'
import { calendarEvents } from '@/lib/google-calendar/ics'
import {
  compareSchedules, findingText, groupFindings, groupText, placeFor, placeKey, titlePlace,
  type AppPlace, type AppVisit,
} from '@/lib/google-calendar/compare'
import { SAMPLE_ICS } from '../fixtures/google-calendar'

/**
 * Week 2, item 7: the Google Calendar check (business rules 27 and 28).
 */

describe('reading the calendar', () => {
  const events = calendarEvents(SAMPLE_ICS, '2026-11-01', '2026-11-15')
  const brief = events.map(e => `${e.day} ${e.start} ${titlePlace(e.title).place}${e.cancelled ? ' (cancelled)' : ''}`)

  it('expands repeats, skips skipped dates, applies a moved occurrence, and reads every kind of time as Los Angeles', () => {
    expect(brief).toEqual([
      '2026-11-02 19:00 Dordick Law Beverly Hills',
      '2026-11-04 06:30 The Suites Spot',
      '2026-11-05 07:00 Burbank Dance Academy (cancelled)',
      '2026-11-05 15:15 Willowcrest School (cancelled)',
      '2026-11-06 05:45 Smash Dink',
      '2026-11-10 19:30 Dordick Law Beverly Hills',
      '2026-11-11 19:00 Dordick Law Beverly Hills',
    ])
  })

  it('keeps to the days asked for', () => {
    expect(calendarEvents(SAMPLE_ICS, '2026-11-10', '2026-11-10').map(e => e.start)).toEqual(['19:30'])
  })
})

describe('which place a title means', () => {
  const places: AppPlace[] = [
    { locationId: 'bh', clientId: 'd', clientName: 'Dordick Law Corporation', locationName: 'Dordick Law Corporation (Beverly Hills)' },
    { locationId: 'dtla', clientId: 'd', clientName: 'Dordick Law Corporation', locationName: 'Dordick Law Corporation DTLA' },
    { locationId: 'wake', clientId: 'w', clientName: 'Wakepoint Recovery', locationName: 'Wakepoint Recovery' },
    { locationId: '1440', clientId: 'c', clientName: '1440 23rd Street Condominiums', locationName: '1440 23rd Street Condominiums' },
    { locationId: 'eg-la', clientId: 'e', clientName: 'Everybody Gym (LA+LB) / Sibling LA', locationName: 'Everybody Gym LA' },
    { locationId: 'eg-lb', clientId: 'e', clientName: 'Everybody Gym (LA+LB) / Sibling LA', locationName: 'Everybody Gym Long Beach' },
  ]

  it('reads the place part of a title', () => {
    expect(titlePlace('CANCELLED - Burbank Dance Academy: Lina')).toEqual({ place: 'Burbank Dance Academy', cancelled: true })
    expect(titlePlace('Para Performance Gym Cleaning - Maggie')).toEqual({ place: 'Para Performance Gym Cleaning', cancelled: false })
    expect(titlePlace('Mas Iron Office Clean')).toEqual({ place: 'Mas Iron Office Clean', cancelled: false })
    expect(placeKey('Dordick Law DTLA: Maggie')).toBe('dordick law dtla')
  })

  it('matches by the words the names share, abbreviations and joined words included', () => {
    expect(placeFor('Dordick Law Beverly Hills: Maggie', places, {}).place?.locationId).toBe('bh')
    expect(placeFor('Dordick Law DTLA: Maggie', places, {}).place?.locationId).toBe('dtla')
    expect(placeFor('Wake Point Recovery: Mayrene', places, {}).place?.locationId).toBe('wake')
    expect(placeFor('1440 23rd St. (Santa Monica Condo Building): Ricardo', places, {}).place?.locationId).toBe('1440')
    expect(placeFor('Everybody Gym (LA): Celeste Cleaning Co.', places, {}).place?.locationId).toBe('eg-la')
  })

  it('a title that fits two places equally is not guessed, and an alias settles it', () => {
    const r = placeFor('Everybody Gym (LB): Celeste Cleaning Co.', places, {})
    expect(r.place).toBeNull()
    expect(r.candidates.length).toBeGreaterThan(1)
    expect(placeFor('Everybody Gym (LB): Celeste Cleaning Co.', places, { 'everybody gym lb': 'eg-lb' }).place?.locationId).toBe('eg-lb')
  })

  it('a title like no client is not placed', () => {
    expect(placeFor('Bria Little Residential Deep Clean: Juan', places, {}).place).toBeNull()
  })
})

describe('comparing a month', () => {
  const places: AppPlace[] = [
    { locationId: 'bh', clientId: 'd', clientName: 'Dordick Law Corporation', locationName: 'Dordick Law Corporation (Beverly Hills)' },
    { locationId: 'suites', clientId: 's', clientName: 'The Suites Spot', locationName: 'The Suites Spot' },
    { locationId: 'smash', clientId: 'm', clientName: 'Smash Dink', locationName: 'Smash Dink' },
    { locationId: 'burbank', clientId: 'b', clientName: 'Burbank Dance Academy', locationName: 'Burbank Dance Academy' },
    { locationId: 'willow', clientId: 'w', clientName: 'Willowcrest School', locationName: 'Willowcrest School' },
  ]
  const v = (id: string, locationId: string, day: string, start: string | null, more: Partial<AppVisit> = {}): AppVisit =>
    ({ id, locationId, day, start, cancelled: false, ...more })
  const events = calendarEvents(SAMPLE_ICS, '2026-11-01', '2026-11-15')

  it('finds each kind of disagreement, and only those', () => {
    const visits = [
      v('d2', 'bh', '2026-11-02', '19:00'),                       // agrees
      v('d4', 'bh', '2026-11-04', '19:00'),                       // Google skipped it: only in the app
      v('d9', 'bh', '2026-11-09', '19:00'),                       // Google moved it to Tue Nov 10
      v('d11', 'bh', '2026-11-11', '20:00', { windowEnd: '22:00' }), // Google 19:00 is before the window: different time
      v('s4', 'suites', '2026-11-04', '09:00'),                   // Google 06:30: different time
      v('m6', 'smash', '2026-11-06', '05:30', { windowEnd: '07:00' }), // Google 05:45 is inside the window: agrees
      v('b5', 'burbank', '2026-11-05', '07:00'),                  // cancelled in Google, on in the app
      v('w5', 'willow', '2026-11-05', '15:15', { cancelled: true }), // cancelled on both: agrees
    ]
    const r = compareSchedules(events, visits, places)
    const kinds = r.findings.map(f => `${f.kind} ${f.appDay ?? '-'} ${f.googleDay ?? '-'}`).sort()
    expect(kinds).toEqual([
      'app_only 2026-11-04 -',
      'cancelled_in_google 2026-11-05 2026-11-05',
      'moved 2026-11-09 2026-11-10',
      'time 2026-11-04 2026-11-04',
      'time 2026-11-11 2026-11-11',
    ])
    expect(r.unplaced).toEqual([])
  })

  it('says it the way rule 27 asks', () => {
    const r = compareSchedules(events, [v('d9', 'bh', '2026-11-09', '19:00'), v('d2', 'bh', '2026-11-02', '19:00'), v('d11', 'bh', '2026-11-11', '19:00')], places)
    const moved = r.findings.find(f => f.kind === 'moved')!
    expect(findingText(moved)).toBe('The app says Mon, Nov 9, but Google Calendar says Tue, Nov 10.')
    expect(moved.googleTitle).toBe('Dordick Law Beverly Hills: Maggie') // the source (rule 28)
  })

  it('a skip in the app that Google Calendar still has', () => {
    const r = compareSchedules(events, [v('s4', 'suites', '2026-11-04', '06:30', { cancelled: true })], places)
    expect(r.findings.filter(f => f.locationId === 'suites').map(f => f.kind)).toEqual(['skipped_in_app'])
  })

  it('a clean only in Google Calendar, and overnight windows', () => {
    const suites = (visits: AppVisit[]) => compareSchedules(events, visits, places).findings.filter(f => f.locationId === 'suites')
    // Google's 06:30 on Nov 4 is not the overnight visit's day (Nov 3), so it is a different day.
    expect(suites([v('s4', 'suites', '2026-11-03', '20:30', { windowEnd: '08:30' })]).map(f => f.kind)).toEqual(['moved'])
    // An overnight window agrees with a start that evening (Dordick 7 PM inside 6:45 PM to 2 AM)...
    const bh = compareSchedules(events, [v('d2', 'bh', '2026-11-02', '18:45', { windowEnd: '02:00' })], places).findings
      .filter(f => f.locationId === 'bh' && f.appDay === '2026-11-02')
    expect(bh).toEqual([])
    // ...but not with a start that morning (6:30 AM is before 8:30 PM, the morning before).
    expect(suites([v('s4', 'suites', '2026-11-04', '20:30', { windowEnd: '08:30' })]).map(f => f.kind)).toEqual(['time'])
    expect(compareSchedules(events, [], places).findings.filter(f => f.kind === 'google_only').map(f => f.googleDay))
      .toEqual(['2026-11-02', '2026-11-04', '2026-11-06', '2026-11-10', '2026-11-11'])
  })

  it('a place Google Calendar has no events for is not compared', () => {
    const r = compareSchedules([], [v('x', 'bh', '2026-11-02', '19:00')], places)
    expect(r.findings).toEqual([])
    expect(r.checkedVisits).toBe(0)
  })

  it('the same time difference on many days is one line', () => {
    const visits = ['2026-11-02', '2026-11-11'].map((d, i) => v(`d${i}`, 'bh', d, '20:00'))
    const groups = groupFindings(compareSchedules(events, visits, places).findings.filter(f => f.kind === 'time'))
    expect(groups).toHaveLength(1)
    expect(groupText(groups[0])).toBe('The app says at 8:00 PM, but Google Calendar says at 7:00 PM, on 2 days (Mon, Nov 2 to Wed, Nov 11).')
  })
})
