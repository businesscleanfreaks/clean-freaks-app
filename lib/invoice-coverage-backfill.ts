/**
 * Coverage for invoices made before coverage existed (2026-10-09).
 *
 * An invoice records which flat-rate months and monthly add-ons it bills
 * (lib/invoice-coverage.ts), so the invoice workspace never offers them again.
 * Invoices made before that record existed have none, so a flat month that
 * was already invoiced (1440 in May, A&B in August) still showed as needing
 * an invoice.
 *
 * This works out the same coverage an invoice gets when it is created today:
 *
 *   - from the cleans its lines are attached to, exactly as invoice creation
 *     does (invoiceCoverage, grouped by the active flat-rate schedules at the
 *     location); and
 *   - for a "Monthly Cleaning — <location> — <period>" line with no clean
 *     attached, from the location it names, the client's active flat-rate
 *     schedule there, and the invoice's billing month.
 *
 * Anything it cannot place with certainty (a location it can't find, two
 * separate flat services at one location) is reported, not guessed. It only
 * adds coverage to invoices that have none, never touches VOID previews, and
 * running it again adds nothing.
 */

import type { PrismaClient } from "@prisma/client"
import { flatBillingGroups, type FlatInterval } from "./flat-rate-groups"
import { coverageKey, invoiceCoverage, monthOf, type Coverage } from "./invoice-coverage"

const MONTHS = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)"
// Lazy: the location ends at the FIRST dash followed by a month and a day, so
// a period written "May 1 - May 31" isn't read as part of the location, while
// a location like "Souzi Zerounian - Home" (no month after its dash) is kept.
const MONTHLY_LINE = new RegExp(`^Monthly Cleaning\\s+[—-]\\s+(.+?)\\s+[—-]\\s+${MONTHS}[a-z]*\\.?\\s+\\d`)

/**
 * The location a flat month's line names, or null when it isn't one. The line
 * is "Monthly Cleaning — <location> — <period>", with "—" or "-" between the
 * parts, and a location name may itself contain " - ".
 */
export function monthlyLineLocation(description: string): string | null {
  const match = description.trim().match(MONTHLY_LINE)
  return match ? match[1].trim() : null
}

/** "Eco-Friendly Products (recurring) - May 1 - May 31, 2026" reads as "Eco-Friendly Products (recurring)". */
const withoutPeriod = (description: string) => description.replace(/(\(recurring\)).*$/, "$1").trim()

export interface CoverageBackfillResult {
  added: Array<{ invoiceNumber: string; client: string; coverage: Coverage; place: string }>
  /** Monthly lines that could not be tied to one flat-rate service. */
  unresolved: Array<{ invoiceNumber: string; client: string; line: string; why: string }>
}

const FLAT_SELECT = {
  id: true, locationId: true, startDate: true, endDate: true, cadenceAnchor: true, pauseFrom: true, pauseTo: true,
  frequency: true, daysOfWeek: true, monthlyPattern: true, customDates: true, defaultClientRate: true,
} as const

export async function backfillInvoiceCoverage(
  db: Pick<PrismaClient, "invoice" | "schedule" | "invoiceCoverage">,
  opts: { apply: boolean },
): Promise<CoverageBackfillResult> {
  const invoices = await db.invoice.findMany({
    where: { status: { not: "VOID" }, coverage: { none: {} } },
    orderBy: { dateCreated: "asc" },
    select: {
      id: true,
      invoiceNumber: true,
      billingPeriodStart: true,
      client: { select: { name: true, locations: { select: { id: true, name: true } } } },
      lineItems: {
        select: {
          description: true,
          jobId: true,
          job: {
            select: {
              scheduleId: true,
              date: true,
              locationId: true,
              schedule: {
                select: {
                  clientPayType: true,
                  recurringAddOnServices: { where: { isRecurring: true }, select: { description: true } },
                },
              },
            },
          },
        },
      },
    },
  })

  const result: CoverageBackfillResult = { added: [], unresolved: [] }

  for (const invoice of invoices) {
    const jobs = invoice.lineItems.flatMap(line => (line.job ? [line.job] : []))
    const monthlyLines = invoice.lineItems
      .filter(line => !line.jobId)
      .map(line => ({ line: line.description, location: monthlyLineLocation(line.description) }))
      .filter((entry): entry is { line: string; location: string } => entry.location !== null)
    if (jobs.length === 0 && monthlyLines.length === 0) continue

    const locationIds = [...new Set([...jobs.map(job => job.locationId), ...invoice.client.locations.map(l => l.id)])]
    const flats = await db.schedule.findMany({
      where: { locationId: { in: locationIds }, isActive: true, clientPayType: "FLAT_RATE" },
      select: FLAT_SELECT,
    })
    const flatsAt = (locationId: string): FlatInterval[] => flats.filter(s => s.locationId === locationId)
    const placeOf = new Map<string, string>()
    const locationName = (id: string) => invoice.client.locations.find(l => l.id === id)?.name ?? "?"

    // Exactly what invoice creation records, from the attached cleans.
    const fromJobs = invoiceCoverage(
      jobs.map(job => ({
        scheduleId: job.scheduleId,
        date: job.date,
        schedule: job.schedule
          ? { clientPayType: job.schedule.clientPayType, recurringAddOns: job.schedule.recurringAddOnServices }
          : null,
      })),
      new Map(flats.map(s => [s.id, flatsAt(s.locationId)])),
      invoice.lineItems.map(line => withoutPeriod(line.description)),
    )
    for (const job of jobs) if (job.scheduleId) placeOf.set(job.scheduleId, locationName(job.locationId))

    // Flat months on lines with no clean attached.
    const fromLines: Coverage[] = []
    for (const { line, location } of monthlyLines) {
      const unresolved = (why: string) =>
        result.unresolved.push({ invoiceNumber: invoice.invoiceNumber, client: invoice.client.name, line, why })
      const place = invoice.client.locations.find(l => l.name.trim().toLowerCase() === location.toLowerCase())
      if (!place) { unresolved(`no location named "${location}"`); continue }
      if (!invoice.billingPeriodStart) { unresolved("the invoice has no billing period"); continue }
      const services = flatsAt(place.id)
      const groups = flatBillingGroups(services)
      const distinct = [...new Set(services.map(s => groups.get(s.id) ?? s.id))]
      if (distinct.length === 0) { unresolved(`no active flat-rate schedule at ${place.name}`); continue }
      if (distinct.length > 1) { unresolved(`${distinct.length} separate flat-rate services at ${place.name}`); continue }
      fromLines.push({ scheduleId: distinct[0], month: monthOf(invoice.billingPeriodStart), kind: "FLAT_MONTH" })
      placeOf.set(distinct[0], place.name)
    }

    const unique = new Map<string, Coverage>()
    for (const coverage of [...fromJobs, ...fromLines]) unique.set(coverageKey(coverage), coverage)
    if (unique.size === 0) continue

    if (opts.apply) {
      await db.invoiceCoverage.createMany({
        data: [...unique.values()].map(coverage => ({ invoiceId: invoice.id, ...coverage })),
        skipDuplicates: true,
      })
    }
    for (const coverage of unique.values()) {
      result.added.push({
        invoiceNumber: invoice.invoiceNumber,
        client: invoice.client.name,
        coverage,
        place: placeOf.get(coverage.scheduleId) ?? "?",
      })
    }
  }

  return result
}
