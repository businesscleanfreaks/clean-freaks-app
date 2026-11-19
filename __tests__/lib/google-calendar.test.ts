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

/** A small calendar, as Google writes one, from the parts given. */
const ics = (...events: string[]) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
  ...events.flatMap(e => ['BEGIN:VEVENT', ...e.trim().split('\n').map(l => l.trim()), 'END:VEVENT']),
  'END:VCALENDAR',
].join('\r\n')

describe('two repeating cleans at the same time (Josh, Nov 18)', () => {
  // Oct 2: OG Slimes and Bad Ladder both start at 9:00 AM. Bad Ladder's Oct 2
  // clean was changed on its own in Google Calendar. That change replaced OG
  // Slimes' clean too, so the check said OG Slimes was only in the app and
  // Bad Ladder was twice in Google Calendar.
  const oct2 = ics(
    `UID:og-slimes\nSUMMARY:OG Slimes Office: Ricardo\nDTSTART;TZID=America/Los_Angeles:20260710T090000\nDTEND;TZID=America/Los_Angeles:20260710T120000\nRRULE:FREQ=WEEKLY`,
    `UID:bad-ladder\nSUMMARY:Bad Ladder: Maggie\nDTSTART;TZID=America/Los_Angeles:20260703T090000\nDTEND;TZID=America/Los_Angeles:20260703T100000\nRRULE:FREQ=WEEKLY;BYDAY=FR,TU`,
    `UID:bad-ladder\nSUMMARY:Bad Ladder: Maggie\nRECURRENCE-ID;TZID=America/Los_Angeles:20261002T090000\nDTSTART;TZID=America/Los_Angeles:20261002T093000\nDTEND;TZID=America/Los_Angeles:20261002T103000`,
  )

  it("a change to one clean doesn't touch another clean at the same time", () => {
    expect(calendarEvents(oct2, '2026-10-02', '2026-10-02').map(e => `${e.start} ${e.title}`)).toEqual([
      '09:00 OG Slimes Office: Ricardo',
      '09:30 Bad Ladder: Maggie',
    ])
  })

  // Nov 13: Bel-Air Dry Cleaners' 6 PM clean moved to Nov 18. That took
  // Libertas' and All Souls' 6 PM cleans off Nov 13 as well.
  const nov13 = ics(
    `UID:libertas\nSUMMARY:Libertas College Preparatory Charter School: Celeste Team\nDTSTART;TZID=America/Los_Angeles:20260904T180000\nDTEND;TZID=America/Los_Angeles:20260904T190000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR`,
    `UID:all-souls\nSUMMARY:All Souls World Language Catholic School: Celeste Cleaning Co\nDTSTART;TZID=America/Los_Angeles:20260810T180000\nDTEND;TZID=America/Los_Angeles:20260810T200000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR`,
    `UID:bel-air\nSUMMARY:Bel-Air Dry Cleaners: Sheyla\nDTSTART;TZID=America/Los_Angeles:20260821T180000\nDTEND;TZID=America/Los_Angeles:20260821T190000\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=FR`,
    `UID:bel-air\nSUMMARY:Bel-Air Dry Cleaners: Sheyla\nRECURRENCE-ID;TZID=America/Los_Angeles:20261113T180000\nDTSTART;TZID=America/Los_Angeles:20261118T180000\nDTEND;TZID=America/Los_Angeles:20261118T190000`,
  )

  it('a clean moved away takes only itself off the day', () => {
    const day = (d: string) => calendarEvents(nov13, d, d).map(e => titlePlace(e.title).place).sort()
    expect(day('2026-11-13')).toEqual(['All Souls World Language Catholic School', 'Libertas College Preparatory Charter School'])
    expect(day('2026-11-18')).toEqual(['All Souls World Language Catholic School', 'Bel-Air Dry Cleaners', 'Libertas College Preparatory Charter School'])
  })

  it('Google splitting a repeating clean ("this and following") keeps both halves', () => {
    const split = ics(
      `UID:libertas\nSUMMARY:Libertas College Preparatory Charter School: Lina\nDTSTART;TZID=America/Los_Angeles:20260831T180000\nDTEND;TZID=America/Los_Angeles:20260831T190000\nRRULE:FREQ=WEEKLY;UNTIL=20260904T065959Z;BYDAY=MO,TU,WE,TH,FR`,
      `UID:libertas\nSUMMARY:Libertas College Preparatory Charter School: Celeste Team\nDTSTART;TZID=America/Los_Angeles:20260904T180000\nDTEND;TZID=America/Los_Angeles:20260904T190000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR`,
    )
    expect(calendarEvents(split, '2026-09-02', '2026-09-07').map(e => `${e.day} ${e.title.split(': ')[1]}`)).toEqual([
      '2026-09-02 Lina', '2026-09-03 Lina', '2026-09-04 Celeste Team', '2026-09-07 Celeste Team',
    ])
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
    // ("Everybody Gym (LB)" used to be the example here; it now reads as Long Beach.)
    const r = placeFor('Dordick Law: Maggie', places, {})
    expect(r.place).toBeNull()
    expect(r.candidates.map(c => c.locationId).sort()).toEqual(['bh', 'dtla'])
    expect(placeFor('Dordick Law: Maggie', places, { 'dordick law': 'dtla' }).place?.locationId).toBe('dtla')
  })

  it('a title like no client is not placed', () => {
    expect(placeFor('Bria Little Residential Deep Clean: Juan', places, {}).place).toBeNull()
  })
})

describe('titles: skipped cleans and Long Beach (Josh, Nov 18)', () => {
  it('"SKIP" in front of a title is a skipped clean, like "CANCELLED"', () => {
    expect(titlePlace('SKIP - Lure Digital: Maggie')).toEqual({ place: 'Lure Digital', cancelled: true })
    expect(titlePlace('SKIP Everybody Gym (LA): Celeste Cleaning Co.')).toEqual({ place: 'Everybody Gym (LA)', cancelled: true })
    expect(titlePlace('Skipper Studio: Lina').cancelled).toBe(false)
  })

  it('"(LB)" is the Long Beach location', () => {
    const gyms: AppPlace[] = ['Everybody Gym LA', 'Everybody Gym Long Beach', 'Sibling LA'].map((name, i) => ({
      locationId: `g${i}`, clientId: 'eg', clientName: 'Everybody Gym (LA+LB) / Sibling LA', locationName: name,
    }))
    expect(placeFor('Everybody Gym (LB): Celeste Cleaning Co.', gyms, {}).place?.locationName).toBe('Everybody Gym Long Beach')
    expect(placeFor('Everybody Gym (LA): Celeste Cleaning Co.', gyms, {}).place?.locationName).toBe('Everybody Gym LA')
  })
})

describe('a place Google Calendar only has one-time events for (Josh, Nov 19)', () => {
  // InfoCheck Suite 205's two extra cleans, matched to InfoCheck. InfoCheck's
  // daily cleans are under the 710 building's one Google event, not its own.
  const info: AppPlace = { locationId: 'info', clientId: 'i', clientName: '710: InfoCheck Solutions', locationName: '710 S. Victory Blvd (InfoCheck Solutions)' }
  const aliases = { 'infocheck suite 205 post renovation clean': 'info', 'infocheck suite 205 regular clean': 'info' }
  const visit = (id: string, day: string, start: string): AppVisit => ({ id, locationId: 'info', day, start, cancelled: false })
  const daily = ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-12', '2026-10-13'].map((d, i) => visit(`r${i}`, d, '18:30'))
  const extras = [visit('x1', '2026-10-04', '09:00'), visit('x2', '2026-10-12', '10:00')]
  const ev = (day: string, start: string, title: string, recurring: boolean) => ({ id: `${title}|${day}`, title, day, start, end: null, cancelled: false, recurring })

  it("is compared on those events alone: its daily visits aren't missing from Google", () => {
    const r = compareSchedules([
      ev('2026-10-04', '09:00', 'InfoCheck Suite 205 Post-Renovation Clean: Mayrene', false),
      ev('2026-10-12', '10:00', 'InfoCheck Suite 205 Regular Clean: Maggie', false),
    ], [...daily, ...extras], [info], aliases)
    expect(r.findings).toEqual([])
    expect(r.unplaced).toEqual([])
  })

  it('a one-time event with no visit near it is still reported', () => {
    const r = compareSchedules([ev('2026-10-20', '09:00', 'InfoCheck Suite 205 Post-Renovation Clean: Mayrene', false)], [...daily, ...extras], [info], aliases)
    expect(r.findings.map(f => [f.kind, f.googleDay])).toEqual([['google_only', '2026-10-20']])
  })

  it('a place with a repeating event is compared in full', () => {
    const r = compareSchedules([ev('2026-10-01', '18:30', 'InfoCheck Suite 205 Regular Clean: Maggie', true)], daily.slice(0, 2), [info], aliases)
    expect(r.findings.map(f => [f.kind, f.appDay])).toEqual([['app_only', '2026-10-02']])
  })
})

describe('events the check cannot place', () => {
  it('lists every one, with its day and time, not just the titles', () => {
    const places: AppPlace[] = [{ locationId: 'l1', clientId: 'c1', clientName: 'Smash Dink', locationName: 'Smash Dink' }]
    const ev = (day: string, start: string, title: string) => ({ id: `${title}|${day}`, title, day, start, end: null, cancelled: false })
    const r = compareSchedules([
      ev('2026-11-16', '09:00', 'Westside School of Ballet: Ricardo'),
      ev('2026-11-17', '09:00', 'Westside School of Ballet: Ricardo'),
      ev('2026-11-17', '14:00', 'Westside School of Ballet: Ricardo'),
      ev('2026-11-11', '10:00', 'Bria Little Residential Deep Clean: Juan'),
    ], [], places)
    expect(r.unplaced.map(u => [u.title, u.events])).toEqual([
      ['Bria Little Residential Deep Clean: Juan', [{ day: '2026-11-11', start: '10:00' }]],
      ['Westside School of Ballet: Ricardo', [{ day: '2026-11-16', start: '09:00' }, { day: '2026-11-17', start: '09:00' }, { day: '2026-11-17', start: '14:00' }]],
    ])
    expect(r.unplaced.reduce((n, u) => n + u.events.length, 0)).toBe(4)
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
