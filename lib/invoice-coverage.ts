/**
 * Which monthly charges an invoice bills, so the same work is never billed
 * twice (Josh's rule 17) · and nothing is left looking unbilled once it has
 * been.
 *
 * Per-clean work is tied to its invoice through the line's clean. Two charges
 * have no clean of their own:
 *
 *   - a flat-rate service's month: one "Monthly Cleaning" line for the whole
 *     month, and
 *   - a schedule's recurring add-ons: one line each per month.
 *
 * Nothing recorded which invoice billed those, so after a flat month was
 * invoiced the workspace offered it again, still "Not sent", even after the
 * invoice went out (audit #1). An invoice now records what it covers: the
 * service (its billing group, lib/flat-rate-groups.ts) and the month.
 *
 * It is worked out from the cleans the invoice was made for, which the
 * workspace already sends, so the workspace itself does not change. Invoices
 * read from Gmail later will record their coverage the same way.
 *
 * Pure: no Prisma.
 */

import { flatBillingGroups, type FlatInterval } from "./flat-rate-groups"

export type CoverageKind = "FLAT_MONTH" | "RECURRING_ADD_ONS"

export interface Coverage {
  /** The billing group (a flat service) or the schedule (recurring add-ons). */
  scheduleId: string
  /** "YYYY-MM". */
  month: string
  kind: CoverageKind
}

export interface CoverageJob {
  scheduleId: string | null
  date: Date
  schedule: {
    clientPayType: string | null
    recurringAddOns: Array<{ description: string }>
  } | null
}

export const monthOf = (date: Date) => date.toISOString().slice(0, 7)

export const coverageKey = (c: Coverage) => `${c.scheduleId}:${c.month}:${c.kind}`

/** The description the invoice workspace gives a recurring add-on's line. */
export const recurringLineDescription = (addOnDescription: string) => `${addOnDescription} (recurring)`

/**
 * What an invoice made for these cleans covers.
 *
 * `flatSchedulesByScheduleId` gives, for each flat-rate schedule, every
 * flat-rate schedule at its location · the intervals a pause or a change made
 * going forward split one service into, so they resolve to one service.
 * `lineDescriptions` are the invoice's lines: a schedule's recurring add-ons
 * are covered only if their line is actually on the invoice, so one taken off
 * during review stays billable.
 */
export function invoiceCoverage(
  jobs: CoverageJob[],
  flatSchedulesByScheduleId: ReadonlyMap<string, FlatInterval[]>,
  lineDescriptions: string[],
): Coverage[] {
  const onInvoice = new Set(lineDescriptions.map(d => d.trim()))
  const out = new Map<string, Coverage>()
  const add = (c: Coverage) => out.set(coverageKey(c), c)

  for (const job of jobs) {
    if (!job.scheduleId || !job.schedule) continue
    const month = monthOf(job.date)
    if (job.schedule.clientPayType === "FLAT_RATE") {
      const siblings = flatSchedulesByScheduleId.get(job.scheduleId) ?? []
      const group = flatBillingGroups(siblings).get(job.scheduleId) ?? job.scheduleId
      add({ scheduleId: group, month, kind: "FLAT_MONTH" })
      continue
    }
    const billed = job.schedule.recurringAddOns.some(a => onInvoice.has(recurringLineDescription(a.description)))
    if (billed) add({ scheduleId: job.scheduleId, month, kind: "RECURRING_ADD_ONS" })
  }
  return [...out.values()]
}
