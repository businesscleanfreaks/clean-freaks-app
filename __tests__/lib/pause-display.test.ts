import { describe, it, expect } from 'vitest'
import { pauseNotes } from '@/lib/pause-display'

const noon = (ymd: string) => `${ymd}T12:00:00.000Z`

describe('what a location says about its pauses', () => {
  it('a break ahead, a break under way, and one that is over', () => {
    expect(pauseNotes([
      { id: 'a', pauseFrom: noon('2026-11-10'), pauseTo: noon('2026-11-25'), pauseKind: 'BREAK', pauseName: 'Thanksgiving' },
      { id: 'b', pauseFrom: noon('2026-10-30'), pauseTo: noon('2026-11-08'), pauseKind: 'BREAK' },
      { id: 'c', pauseFrom: noon('2026-10-01'), pauseTo: noon('2026-10-10'), pauseKind: 'BREAK' },
    ], '2026-11-02')).toEqual([
      { scheduleId: 'a', text: 'Break Nov 10 to Nov 25 (Thanksgiving)', canRestart: false, canUndo: true },
      { scheduleId: 'b', text: 'On a break until Nov 8', canRestart: false, canUndo: true },
    ])
  })

  it('an open-ended pause offers a restart until one is set', () => {
    expect(pauseNotes([
      { id: 'p', pauseFrom: noon('2026-11-01'), pauseTo: null, pauseKind: 'PAUSE' },
      { id: 'q', pauseFrom: noon('2026-11-09'), pauseTo: noon('2026-11-30'), pauseKind: 'PAUSE' },
    ], '2026-11-02')).toEqual([
      { scheduleId: 'p', text: 'Paused from Nov 1 until a restart is set', canRestart: true, earliestRestart: '2026-11-02', canUndo: true },
      { scheduleId: 'q', text: 'Pausing from Nov 9, restarts Dec 1', canRestart: false, canUndo: true },
    ])
  })

  it('the restart dialog opens on the first day it can restart: after the pause starts, not in the past', () => {
    const notes = pauseNotes([
      { id: 'future', pauseFrom: noon('2026-12-07'), pauseTo: null, pauseKind: 'PAUSE' },
      { id: 'started', pauseFrom: noon('2026-11-01'), pauseTo: null, pauseKind: 'PAUSE' },
      { id: 'today', pauseFrom: noon('2026-11-17'), pauseTo: null, pauseKind: 'PAUSE' },
    ], '2026-11-17')
    expect(notes.map(n => [n.scheduleId, n.earliestRestart])).toEqual([
      ['future', '2026-12-08'],
      ['started', '2026-11-17'],
      ['today', '2026-11-18'],
    ])
  })

  it('a client stop is restarted from the client menu, not here', () => {
    expect(pauseNotes([{ id: 's', pauseFrom: noon('2026-11-02'), pauseTo: null, pauseKind: 'CLIENT_STOP' }], '2026-11-02'))
      .toEqual([{ scheduleId: 's', text: 'Stopped with the client from Nov 2', canRestart: false, canUndo: false }])
  })

  it('older pauses (no kind stored) read as a break with an end, else a pause', () => {
    expect(pauseNotes([
      { id: 'x', pauseFrom: noon('2026-11-05'), pauseTo: noon('2026-11-06') },
      { id: 'y', pauseFrom: noon('2026-11-05'), pauseTo: null },
    ], '2026-11-02').map(n => n.text)).toEqual(['Break Nov 5 to Nov 6', 'Pausing from Nov 5 until a restart is set'])
  })
})
