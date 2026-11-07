/**
 * What happens to a schedule's visits when it is given an end date.
 *
 * An edit rebuilds visits from today forward only (lib/regenerate-schedule-jobs
 * regenerationStartDate), so an end date set in the past left every visit
 * between the end and today in place. The nightly completion then marked them
 * done because the schedule was still active (Josh's audit #2: Dordick Beverly
 * Hills had a second visit every weekday of October from an old, ended plan).
 *
 * A clean after a schedule's end never happened, so those visits go. Except:
 *   - one already paid to the cleaner or the vendor, or on a sent or paid
 *     invoice: that is a record, so it stays and is reported;
 *   - one moved there by hand (its date is its own): someone placed it on
 *     purpose, so it stays and is reported.
 * A visit on a draft invoice comes off the draft first.
 */

import type { Prisma, PrismaClient } from "@prisma/client"
import { removeJobsFromDraftInvoices } from "./job-cancellation"
import { hasFinalInvoice } from "./invoice-status"

type Db = PrismaClient | Prisma.TransactionClient

export interface KeptVisit {
  id: string
  date: string
  reason: "paid" | "invoiced" | "moved"
}

export interface EndClearResult {
  removed: number
  kept: KeptVisit[]
}

/** The visits after the end date that can't go, and why. Pure. */
export function whyKept(visit: {
  subcontractorPaid: boolean
  vendorPaid: boolean
  overrides: readonly string[]
  invoiceLineItems: { invoice: { status: string } | null }[]
}): KeptVisit["reason"] | null {
  if (visit.subcontractorPaid || visit.vendorPaid) return "paid"
  if (hasFinalInvoice(visit.invoiceLineItems)) return "invoiced"
  if (visit.overrides.includes("date")) return "moved"
  return null
}

/** Remove a schedule's visits dated after its end date, keeping records. */
export function clearVisitsAfterEnd(db: PrismaClient, scheduleId: string, endDate: Date): Promise<EndClearResult> {
  // The end date is a day stored at noon UTC: anything on a later day is after it.
  const dayAfter = new Date(Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate() + 1))
  return clearVisits(db, scheduleId, { gte: dayAfter })
}

/**
 * A start date moved later: the visits from today up to the new start never
 * happen, so they go, with the same records kept. The rebuild only reaches
 * from the start date, so they used to stay (an every-two-weeks client moved
 * a week later kept its old first clean). Nothing before today is touched.
 */
export function clearVisitsBeforeStart(db: PrismaClient, scheduleId: string, today: Date, newStart: Date): Promise<EndClearResult> {
  const from = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()))
  const until = new Date(Date.UTC(newStart.getUTCFullYear(), newStart.getUTCMonth(), newStart.getUTCDate()))
  if (until <= from) return Promise.resolve({ removed: 0, kept: [] })
  return clearVisits(db, scheduleId, { gte: from, lt: until })
}

async function clearVisits(db: PrismaClient, scheduleId: string, date: { gte: Date; lt?: Date }): Promise<EndClearResult> {
  const visits = await db.job.findMany({
    where: { scheduleId, date },
    select: {
      id: true,
      date: true,
      subcontractorPaid: true,
      vendorPaid: true,
      overrides: true,
      invoiceLineItems: { select: { invoice: { select: { status: true } } } },
    },
  })
  const kept: KeptVisit[] = []
  const removable: string[] = []
  for (const v of visits) {
    const reason = whyKept(v)
    if (reason) kept.push({ id: v.id, date: v.date.toISOString().slice(0, 10), reason })
    else removable.push(v.id)
  }
  if (removable.length > 0) {
    await db.$transaction(async (tx: Db) => {
      await removeJobsFromDraftInvoices(tx as Prisma.TransactionClient, removable)
      await (tx as Prisma.TransactionClient).job.deleteMany({ where: { id: { in: removable } } })
    })
  }
  return { removed: removable.length, kept }
}
