/**
 * The warning shown after a schedule is given an end date and some visits
 * after it could not be removed (lib/schedule-end.ts): they are paid, on a
 * sent invoice, or were moved there by hand. Kept out of schedule-end.ts so
 * the pages can use it without pulling in the database code.
 *
 * Pure.
 */

export interface AfterEnd {
  removed: number
  kept: { date: string; reason: "paid" | "invoiced" | "moved" }[]
}

const REASON = { paid: "paid", invoiced: "on a sent invoice", moved: "moved there by hand" } as const

const shortDay = (ymd: string) =>
  new Date(`${ymd}T12:00:00.000Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })

/** Null when nothing after the end date (or before a later start) was kept. */
export function keptAfterEndNote(
  afterEnd: AfterEnd | null | undefined,
  where: "after the end date" | "before the new start date" = "after the end date",
): string | null {
  if (!afterEnd || afterEnd.kept.length === 0) return null
  const list = afterEnd.kept.map(k => `${shortDay(k.date)} (${REASON[k.reason]})`).join(", ")
  const n = afterEnd.kept.length
  return `${n} visit${n === 1 ? "" : "s"} ${where} ${n === 1 ? "was" : "were"} kept: ${list}. Change or remove ${n === 1 ? "it" : "them"} by hand if ${n === 1 ? "it" : "they"} didn't happen.`
}
