/**
 * The line a location shows for each pause that is still ahead or under way
 * (lib/pause.ts), and what can be done about it from the profile.
 *
 * Pure: no database, safe for the browser.
 */

export interface PausedInterval {
  id: string
  pauseFrom: Date | string | null
  pauseTo: Date | string | null
  pauseKind?: string | null
  pauseName?: string | null
}

export interface PauseNote {
  scheduleId: string
  text: string
  /** An open-ended pause with no restart yet: a restart date can be set. */
  canRestart: boolean
  /**
   * With canRestart, the first day a restart can be set for ("yyyy-MM-dd"):
   * after the pause starts, and not in the past. The restart dialog opens on
   * it; it used to open on today, which is refused for a pause that has not
   * started yet (Nov 17 test round).
   */
  earliestRestart?: string
  /** A pause can be undone from here; a client stop is restarted from the client menu instead. */
  canUndo: boolean
}

const key = (v: Date | string) => (typeof v === "string" ? v.slice(0, 10) : v.toISOString().slice(0, 10))
const day = (ymd: string) =>
  new Date(`${ymd}T12:00:00.000Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
const nextDay = (ymd: string) => key(new Date(new Date(`${ymd}T12:00:00.000Z`).getTime() + 86_400_000))

export function pauseNotes(schedules: readonly PausedInterval[], todayKey: string): PauseNote[] {
  const notes: PauseNote[] = []
  for (const s of schedules) {
    if (!s.pauseFrom) continue
    const from = key(s.pauseFrom)
    const to = s.pauseTo ? key(s.pauseTo) : null
    if (to && to < todayKey) continue // over
    const started = from <= todayKey
    const named = s.pauseName?.trim() ? ` (${s.pauseName.trim()})` : ""
    const kind = s.pauseKind ?? (to ? "BREAK" : "PAUSE")

    if (kind === "BREAK" && to) {
      notes.push({
        scheduleId: s.id,
        text: started ? `On a break until ${day(to)}${named}` : `Break ${day(from)} to ${day(to)}${named}`,
        canRestart: false,
        canUndo: true,
      })
      continue
    }
    const restart = to ? `, restarts ${day(nextDay(to))}` : ""
    if (kind === "CLIENT_STOP") {
      notes.push({
        scheduleId: s.id,
        text: `${started ? "Stopped" : "Stopping"} with the client from ${day(from)}${restart}`,
        canRestart: false,
        canUndo: false,
      })
      continue
    }
    notes.push({
      scheduleId: s.id,
      text: `${started ? "Paused" : "Pausing"} from ${day(from)}${to ? restart : " until a restart is set"}${named}`,
      canRestart: !to,
      ...(!to ? { earliestRestart: nextDay(from) > todayKey ? nextDay(from) : todayKey } : {}),
      canUndo: true,
    })
  }
  return notes
}
