import { describe, it, expect } from 'vitest'
import { afterMidnightWarning, clock12, dayTimeline, isOvernight, timeChoices, windowLabel } from '@/lib/clock'

describe('late-night cleans (checklist 1)', () => {
  it('PINOK: Wednesday 8:30 PM to Thursday 8:30 AM is an overnight window', () => {
    expect(isOvernight('20:30', '08:30')).toBe(true)
    expect(windowLabel('20:30', '08:30')).toBe('8:30 PM to 8:30 AM the next day')
    expect(isOvernight('20:30', '23:30')).toBe(false)
    expect(windowLabel('20:30', '23:30')).toBe('8:30 PM to 11:30 PM')
  })

  it('on the calendar an overnight window runs to the end of its start day, not one hour', () => {
    expect(dayTimeline('20:30', '08:30')).toEqual({ start: 1230, end: 1440 })
    expect(dayTimeline('09:00', '11:00')).toEqual({ start: 540, end: 660 })
    expect(dayTimeline('23:30', null)).toEqual({ start: 1410, end: 1440 })
    expect(dayTimeline(null, '11:00')).toBeNull()
  })

  it('a start after midnight is warned about; a late-evening start is not', () => {
    expect(afterMidnightWarning('00:30', 'Sun, Nov 1')).toBe(
      'Starts at 12:30 AM, after midnight: this clean is on Sun, Nov 1 in the early morning. ' +
      'If it is the night before, put it on the day before at a late time instead, so it counts on the day it starts.')
    expect(afterMidnightWarning('04:45')).not.toBeNull()
    expect(afterMidnightWarning('05:00')).toBeNull()
    expect(afterMidnightWarning('23:00')).toBeNull()
    expect(afterMidnightWarning('')).toBeNull()
  })
})

describe('the job panel times (Josh: an 8:45 end showed as 12:00 AM)', () => {
  it('every 15 minutes', () => {
    const choices = timeChoices()
    expect(choices).toHaveLength(96)
    expect(choices.find(c => c.value === '08:45')?.label).toBe('8:45 AM')
  })

  it('a saved time off the list is kept as a choice, so it shows as itself', () => {
    const choices = timeChoices('23:59', '7:10')
    expect(choices.find(c => c.value === '23:59')?.label).toBe('11:59 PM')
    expect(choices.find(c => c.value === '07:10')?.label).toBe('7:10 AM')
    expect(choices).toHaveLength(98)
  })

  it('reads 12-hour labels', () => {
    expect(clock12('00:00')).toBe('12:00 AM')
    expect(clock12('12:15')).toBe('12:15 PM')
  })
})
