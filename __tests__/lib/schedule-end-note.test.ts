import { describe, it, expect } from 'vitest'
import { keptAfterEndNote } from '@/lib/schedule-end-note'

describe('the note after an end date', () => {
  it('says nothing when every later visit went', () => {
    expect(keptAfterEndNote({ removed: 3, kept: [] })).toBeNull()
    expect(keptAfterEndNote(null)).toBeNull()
  })

  it('names each kept visit and why', () => {
    expect(keptAfterEndNote({ removed: 1, kept: [{ date: '2026-10-12', reason: 'paid' }, { date: '2026-10-19', reason: 'invoiced' }] }))
      .toBe("2 visits after the end date were kept: Oct 12 (paid), Oct 19 (on a sent invoice). Change or remove them by hand if they didn't happen.")
    expect(keptAfterEndNote({ removed: 0, kept: [{ date: '2026-10-21', reason: 'moved' }] }))
      .toBe("1 visit after the end date was kept: Oct 21 (moved there by hand). Change or remove it by hand if it didn't happen.")
  })

  it('says the same for visits kept before a later start date', () => {
    expect(keptAfterEndNote({ removed: 1, kept: [{ date: '2026-11-10', reason: 'paid' }] }, 'before the new start date'))
      .toBe("1 visit before the new start date was kept: Nov 10 (paid). Change or remove it by hand if it didn't happen.")
  })
})
