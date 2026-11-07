"use client"

import { afterMidnightWarning, clock12, isOvernight } from "@/lib/clock"

/**
 * Under a visit's or schedule's time fields: says when a window ends the next
 * morning, and warns about a start after midnight (lib/clock.ts).
 */
export function TimeNotes({
  start,
  end,
  dayLabel,
}: {
  start?: string | null
  end?: string | null
  /** The visit's day, when the form knows it ("Sat, Oct 31"). */
  dayLabel?: string
}) {
  const warning = afterMidnightWarning(start, dayLabel)
  const overnight = isOvernight(start, end)
  if (!warning && !overnight) return null
  return (
    <div className="space-y-1.5 text-xs leading-snug">
      {overnight && (
        <p className="text-blue-700">
          Ends at {clock12(end)} the next morning. The clean counts on the day it starts.
        </p>
      )}
      {warning && (
        <p className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-2 text-amber-900">{warning}</p>
      )}
    </div>
  )
}
