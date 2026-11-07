/**
 * A made-up Google Calendar export in the shape of the real one (no real
 * client data): Los Angeles time zone, a twice-weekly repeat with a skipped
 * date (EXDATE) and one occurrence moved (RECURRENCE-ID), a UTC time, a
 * floating time, a "CANCELLED - " title and a cancelled status. November 1,
 * 2026 is the end of daylight saving.
 *
 * Expected for Nov 1 to Nov 15, Los Angeles:
 *   Nov 2  19:00  Dordick Law Beverly Hills
 *   Nov 4  06:30  The Suites Spot          (14:30 UTC)
 *   Nov 5  07:00  Burbank Dance Academy    (cancelled by title)
 *   Nov 5  15:15  Willowcrest School       (cancelled by status)
 *   Nov 6  05:45  Smash Dink               (floating time)
 *   Nov 10 19:30  Dordick Law Beverly Hills (moved from Mon Nov 9)
 *   Nov 11 19:00  Dordick Law Beverly Hills
 * and no Dordick on Nov 4 (skipped) or Nov 9 (moved).
 */
export const SAMPLE_ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//Google Inc//Google Calendar 70.9054//EN',
  'X-WR-CALNAME:Clean Freaks Jobs',
  'BEGIN:VTIMEZONE',
  'TZID:America/Los_Angeles',
  'BEGIN:DAYLIGHT',
  'TZOFFSETFROM:-0800',
  'TZOFFSETTO:-0700',
  'TZNAME:PDT',
  'DTSTART:19700308T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU',
  'END:DAYLIGHT',
  'BEGIN:STANDARD',
  'TZOFFSETFROM:-0700',
  'TZOFFSETTO:-0800',
  'TZNAME:PST',
  'DTSTART:19701101T020000',
  'RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VEVENT',
  'UID:dordick-bh@test',
  'DTSTART;TZID=America/Los_Angeles:20261026T190000',
  'DTEND;TZID=America/Los_Angeles:20261026T210000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261130T235959Z',
  'EXDATE;TZID=America/Los_Angeles:20261104T190000',
  'SUMMARY:Dordick Law Beverly Hills: Maggie',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:dordick-bh@test',
  'RECURRENCE-ID;TZID=America/Los_Angeles:20261109T190000',
  'DTSTART;TZID=America/Los_Angeles:20261110T193000',
  'DTEND;TZID=America/Los_Angeles:20261110T213000',
  'SUMMARY:Dordick Law Beverly Hills: Maggie',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:suites@test',
  'DTSTART:20261104T143000Z',
  'DTEND:20261104T153000Z',
  'SUMMARY:The Suites Spot: Lina',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:smash@test',
  'DTSTART:20261106T054500',
  'DTEND:20261106T074500',
  'SUMMARY:Smash Dink: Lina',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:burbank@test',
  'DTSTART;TZID=America/Los_Angeles:20261105T070000',
  'DTEND;TZID=America/Los_Angeles:20261105T090000',
  'SUMMARY:CANCELLED - Burbank Dance Academy: Lina',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:willow@test',
  'DTSTART;TZID=America/Los_Angeles:20261105T151500',
  'DTEND;TZID=America/Los_Angeles:20261105T171500',
  'STATUS:CANCELLED',
  'SUMMARY:Willowcrest School: Celeste Cleaning Co.',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')
