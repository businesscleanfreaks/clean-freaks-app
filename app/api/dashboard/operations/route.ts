import { differenceInCalendarDays, endOfDay, endOfMonth, format, startOfMonth } from "date-fns"
import { NextRequest, NextResponse } from "next/server"
import { handleApiError } from "@/lib/api-error-handler"
import { requireAuth } from "@/lib/auth"
import { businessNow } from "@/lib/business-time"
import { prisma } from "@/lib/db"

export const dynamic = "force-dynamic"

function getPeriod(request: NextRequest) {
  const now = businessNow()
  const params = new URL(request.url).searchParams
  const year = Number(params.get("year") ?? now.getFullYear())
  const month = Number(params.get("month") ?? now.getMonth())
  if (!Number.isInteger(year) || year < 2000 || year > 2200 || !Number.isInteger(month) || month < 0 || month > 11) {
    throw new Error("Invalid dashboard month")
  }
  const date = new Date(year, month, 1)
  return { start: startOfMonth(date), end: endOfMonth(date), key: format(date, "yyyy-MM") }
}

export async function GET(request: NextRequest) {
  try {
    await requireAuth()
    const period = getPeriod(request)
    const now = endOfDay(businessNow())

    const jobs = await prisma.job.findMany({
      where: {
        date: { gte: period.start, lte: period.end },
        status: { not: "CANCELLED" },
        location: { client: { isActive: true } },
      },
      select: {
        id: true,
        date: true,
        status: true,
        clientRate: true,
        subcontractorRate: true,
        invoiced: true,
        subcontractorPaid: true,
        vendorPaid: true,
        isTrial: true,
        scheduleId: true,
        subcontractorId: true,
        vendorId: true,
        location: {
          select: {
            id: true,
            name: true,
            client: {
              select: {
                id: true,
                name: true,
                propertyType: true,
                invoiceFrequency: true,
                preferredPaymentMethod: true,
              },
            },
          },
        },
        schedule: {
          select: {
            id: true,
            startDate: true,
            frequency: true,
            clientPayType: true,
          },
        },
        subcontractor: { select: { id: true, name: true } },
        vendor: { select: { id: true, name: true } },
      },
      orderBy: [{ date: "asc" }, { location: { client: { name: "asc" } } }],
    })

    const launchMap = new Map<string, {
      id: string
      clientId: string
      clientName: string
      date: Date
      locationIds: Set<string>
      isTrial: boolean
    }>()
    const seenSchedules = new Set<string>()

    // A change going forward (or a split) ends one interval and starts the
    // next: the same client carrying on, not a first clean. An interval counts
    // as a continuation when an earlier one at the same place ended within a
    // week of its start.
    const recentStarts = new Map<string, { locationId: string; startDate: Date }>()
    for (const job of jobs) {
      if (!job.schedule) continue
      const daysFromStart = differenceInCalendarDays(job.date, job.schedule.startDate)
      if (daysFromStart >= 0 && daysFromStart <= 14) {
        recentStarts.set(job.schedule.id, { locationId: job.location.id, startDate: job.schedule.startDate })
      }
    }
    const continued = new Set<string>()
    if (recentStarts.size > 0) {
      const earlier = await prisma.schedule.findMany({
        where: {
          locationId: { in: Array.from(new Set(Array.from(recentStarts.values(), (s) => s.locationId))) },
          endDate: { not: null },
        },
        select: { id: true, locationId: true, endDate: true },
      })
      for (const [scheduleId, s] of Array.from(recentStarts)) {
        const follows = earlier.some((e) => {
          if (e.id === scheduleId || e.locationId !== s.locationId || !e.endDate) return false
          const gap = differenceInCalendarDays(s.startDate, e.endDate)
          return gap >= 0 && gap <= 7
        })
        if (follows) continued.add(scheduleId)
      }
    }

    for (const job of jobs) {
      const daysFromStart = job.schedule
        ? differenceInCalendarDays(job.date, job.schedule.startDate)
        : Number.POSITIVE_INFINITY
      const isFirstClean = Boolean(
        job.scheduleId
        && !seenSchedules.has(job.scheduleId)
        && !continued.has(job.scheduleId)
        && daysFromStart >= 0
        && daysFromStart <= 14,
      )
      if (job.scheduleId) seenSchedules.add(job.scheduleId)
      if (!job.isTrial && !isFirstClean) continue

      const client = job.location.client
      const existing = launchMap.get(client.id)
      if (existing) {
        existing.locationIds.add(job.location.id)
        existing.isTrial = existing.isTrial || job.isTrial
        if (job.date < existing.date) existing.date = job.date
      } else {
        launchMap.set(client.id, {
          id: job.id,
          clientId: client.id,
          clientName: client.name,
          date: job.date,
          locationIds: new Set([job.location.id]),
          isTrial: job.isTrial,
        })
      }
    }

    // A trial runs over several cleans, often across months: the card names
    // its whole run, not only the first night ("Trial Oct 2" for a trial that
    // runs to Nov 1, Josh Oct 23).
    const trialClientIds = Array.from(launchMap.values()).filter(item => item.isTrial).map(item => item.clientId)
    const trialRuns = trialClientIds.length === 0 ? [] : await prisma.job.findMany({
      where: { isTrial: true, status: { not: "CANCELLED" }, location: { clientId: { in: trialClientIds } } },
      select: { date: true, location: { select: { clientId: true } } },
    })
    const runOf = new Map<string, { first: Date; last: Date }>()
    for (const job of trialRuns) {
      const run = runOf.get(job.location.clientId)
      runOf.set(job.location.clientId, {
        first: run && run.first < job.date ? run.first : job.date,
        last: run && run.last > job.date ? run.last : job.date,
      })
    }
    // Service days are stored at noon UTC: read them as days, not instants.
    const dayLabel = (d: Date, pattern: string) => format(new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()), pattern)

    const trials = Array.from(launchMap.values()).map((item) => {
      const run = item.isTrial ? runOf.get(item.clientId) : undefined
      const starting = item.locationIds.size > 1
        ? `${item.locationIds.size} locations starting ${dayLabel(item.date, "EEEE, MMM d")}`
        : `${item.isTrial ? "Trial" : "First clean"} ${dayLabel(item.date, "EEEE, MMM d")}`
      return {
        id: item.id,
        clientId: item.clientId,
        clientName: item.clientName,
        date: item.date.toISOString(),
        kind: item.isTrial ? "TRIAL" : "FIRST_CLEAN",
        detail: run && run.last.getTime() !== run.first.getTime()
          ? `Trial ${dayLabel(run.first, "MMM d")} to ${dayLabel(run.last, "MMM d")}`
          : starting,
      }
    })

    const manualCharges = jobs
      .filter((job) => {
        const client = job.location.client
        const isDue = job.status === "COMPLETED" || job.date <= now
        const isPerClean = (job.schedule?.clientPayType ?? "PER_CLEAN") !== "FLAT_RATE"
        const isManualFlow = client.invoiceFrequency === "AFTER_EACH_CLEAN"
          || client.propertyType === "RESIDENTIAL"
          || client.preferredPaymentMethod === "ZELLE"
        return Boolean(job.scheduleId && !job.invoiced && job.clientRate > 0 && isDue && isPerClean && isManualFlow)
      })
      .map((job) => ({
        id: job.id,
        clientId: job.location.client.id,
        clientName: job.location.client.name,
        amount: job.clientRate,
        date: job.date.toISOString(),
        detail: [job.schedule?.frequency?.replaceAll("_", " "), job.location.client.preferredPaymentMethod || "Invoice"]
          .filter(Boolean)
          .join(", "),
      }))

    // An extra clean for a recurring client, done by a cleaner, goes on that
    // client's monthly invoice and is paid with the month: it is not a one-off
    // clean to invoice and pay on its own (Josh: InfoCheck's Suite 205 extras
    // are not one-time cleans). One-time clients' jobs and vendor jobs are.
    const looseJobs = jobs.filter((job) => !job.scheduleId && (job.status === "COMPLETED" || job.date <= now))
    const recurringPlans = looseJobs.length === 0 ? [] : await prisma.schedule.findMany({
      where: {
        isActive: true,
        location: { clientId: { in: Array.from(new Set(looseJobs.map((job) => job.location.client.id))) } },
      },
      select: { startDate: true, endDate: true, location: { select: { clientId: true } } },
    })
    const onRecurringPlan = (clientId: string, date: Date) => recurringPlans.some((plan) =>
      plan.location.clientId === clientId
      && differenceInCalendarDays(date, plan.startDate) >= 0
      && (!plan.endDate || differenceInCalendarDays(plan.endDate, date) >= 0))
    const oneOffJobs = looseJobs.filter((job) => job.vendorId || !onRecurringPlan(job.location.client.id, job.date))
    const cleanerIds = Array.from(new Set(oneOffJobs.flatMap((job) => job.subcontractorId ? [job.subcontractorId] : [])))
    const vendorIds = Array.from(new Set(oneOffJobs.flatMap((job) => job.vendorId ? [job.vendorId] : [])))
    const oneOffPeriods = Array.from(new Set(oneOffJobs.map((job) => format(job.date, "yyyy-MM"))))

    const [cleanerInvoices, vendorInvoices] = await Promise.all([
      cleanerIds.length && oneOffPeriods.length
        ? prisma.cleanerInvoice.findMany({
            where: { subcontractorId: { in: cleanerIds }, period: { in: oneOffPeriods }, status: { in: ["MATCHED", "RESOLVED"] } },
            select: { subcontractorId: true, period: true },
          })
        : [],
      vendorIds.length && oneOffPeriods.length
        ? prisma.vendorInvoice.findMany({
            where: { vendorId: { in: vendorIds }, period: { in: oneOffPeriods }, status: { in: ["MATCHED", "RESOLVED"] } },
            select: { vendorId: true, period: true },
          })
        : [],
    ])

    const invoiceKeys = new Set([
      ...cleanerInvoices.map((invoice) => `cleaner:${invoice.subcontractorId}:${invoice.period}`),
      ...vendorInvoices.map((invoice) => `vendor:${invoice.vendorId}:${invoice.period}`),
    ])

    const oneOffs = oneOffJobs.map((job) => {
      const workerType = job.vendorId ? "vendor" : "cleaner"
      const workerId = job.vendorId || job.subcontractorId
      const workerName = job.vendor?.name || job.subcontractor?.name || "Unassigned"
      const workerPaid = job.vendorId ? job.vendorPaid : job.subcontractorPaid
      const hasWorkerInvoice = workerId
        ? invoiceKeys.has(`${workerType}:${workerId}:${format(job.date, "yyyy-MM")}`)
        : true
      const stage = !job.invoiced
        ? "INVOICE_CLIENT"
        : !workerPaid && !hasWorkerInvoice
          ? "GET_WORKER_INVOICE"
          : !workerPaid && job.subcontractorRate > 0
            ? "PAY_WORKER"
            : "DONE"

      return {
        id: job.id,
        clientId: job.location.client.id,
        clientName: job.location.client.name,
        locationName: job.location.name,
        date: job.date.toISOString(),
        clientAmount: job.clientRate,
        workerAmount: job.subcontractorRate,
        workerId,
        workerName,
        workerType,
        invoiced: job.invoiced,
        hasWorkerInvoice,
        workerPaid,
        stage,
      }
    })

    return NextResponse.json(
      { trials, manualCharges, oneOffs, period: period.key },
      // Not cached: reused for up to a minute, an edit made elsewhere (a break, a payment) showed on the invoice but not here (audit, Dec 5).
      { headers: { "Cache-Control": "private, no-store" } },
    )
  } catch (error) {
    return handleApiError(error, "Failed to load dashboard operations")
  }
}
