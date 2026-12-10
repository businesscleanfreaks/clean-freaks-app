/**
 * Invoice candidates: each client's expected invoice for a billing period,
 * with its line items, exceptions and status, built WITHOUT creating any
 * invoice. This powers the Invoice Review Queue (GET /api/invoices/candidates).
 *
 * Split out of the route, which was one 1,100-line function (audit, Dec 5):
 * the period's data is read once (loadPeriodData), then each client is built
 * on its own (clientCandidates), from its exceptions and the line items for
 * its billing type (flatRateLineItems, perCleanLineItems).
 */
import { businessNow, businessTodayKey, hasHappened } from '@/lib/business-time'
import { prisma } from "@/lib/db"
import { startOfMonth, endOfMonth, format } from "date-fns"
import { getBillingStartDate } from "@/lib/billing-settings"
import { computeClientProrationBatch } from "@/lib/proration"
import { calculateScheduleDates } from "@/lib/regenerate-schedule-jobs"
import { ensureOperationalDataForDateRange } from "@/lib/operational-reconciliation"
import { computePauseInvoiceAdjustment } from "@/lib/pause-billing"
import { consumableLinesFor, type ConsumableKind } from '@/lib/consumables'
import { flatBillingGroups, groupOverlapsPeriod, intervalForPeriod, midMonthPriceChange } from '@/lib/flat-rate-groups'
import { recurringLineDescription, type CoverageKind } from '@/lib/invoice-coverage'
import { roundCurrency } from '@/lib/pause-credit'
import { invoiceCandidateKey } from '@/lib/invoice-candidate-key'

function jobMatchesScheduleDay(job: {
  date: Date
  schedule?: { frequency: string; daysOfWeek: string | null } | null
}) {
  if (!job.schedule?.daysOfWeek) return true

  const weeklyFrequencies = new Set(['WEEKLY', 'BI_WEEKLY', 'EVERY_3_WEEKS', 'EVERY_4_WEEKS', 'EVERY_6_WEEKS'])
  if (!weeklyFrequencies.has(job.schedule.frequency)) return true

  try {
    const daysOfWeek = JSON.parse(job.schedule.daysOfWeek) as number[]
    return daysOfWeek.includes(job.date.getUTCDay())
  } catch {
    return true
  }
}

function formatUtcCalendarDate(date: Date, includeYear = false) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
    ...(includeYear ? { year: 'numeric' } : {}),
  }).format(date)
}

function utcDateKey(date: Date) {
  return date.toISOString().slice(0, 10)
}

function compactLocationName(clientName: string, locationName: string) {
  let compact = locationName.trim()
  const escapedClient = clientName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  compact = compact
    .replace(new RegExp(`^${escapedClient}\\s*\\(([^)]+)\\)\\s*$`, 'i'), '$1')
    .replace(new RegExp(`^${escapedClient}\\s*[-–—:]?\\s*`, 'i'), '')
    .trim()
  return compact || locationName
}

export interface CandidateLineItem {
  description: string
  quantity: number
  price: number
  sourceType: 'JOB' | 'ADD_ON' | 'FLAT_RATE' | 'RECURRING_ADD_ON' | 'PRORATION' | 'PAUSE_ADJUSTMENT' | 'CANCELLATION_FEE' | 'CONSUMABLE'
  sourceId?: string
  jobId?: string
  scheduleId?: string
  billingGroupId?: string
  locationId?: string
  locationName?: string
}

export interface CandidateException {
  type: 'SKIPPED' | 'RESCHEDULED' | 'ONE_TIME_ADD_ON' | 'MISSING_EMAIL' | 'PRICE_CHANGE' | 'ONE_OFF_JOB' | 'EXTRA_CLEAN' | 'DRAFT_OUTDATED'
  message: string
  scheduleId?: string | null
  locationId?: string
}

export interface Candidate {
  candidateId: string
  clientId: string
  clientName: string
  billingType: string
  status: 'READY' | 'NEEDS_ATTENTION' | 'DRAFT_EXISTS' | 'SENT' | 'PAID'
  scheduleSummary: string
  lineItems: CandidateLineItem[]
  exceptions: CandidateException[]
  /** A draft prepared early whose month now comes to a different total (week 3 item 8). */
  draftOutdated?: DraftOutdated
  total: number
  existingInvoiceId?: string
  existingInvoiceNumber?: string
  existingInvoiceStatus?: string
  jobCount: number
  completedCount: number
  hasEmail: boolean
  jobIds: string[]
  /** One visit's day ("yyyy-MM-dd") for a client invoiced after each clean; else the review's month. */
  period?: string
}

interface PeriodDates {
  periodStart: Date
  periodEnd: Date
  /** The period start, or the billing start date if that is later. */
  effectivePeriodStart: Date
  /** The period as calendar days at noon UTC, the way schedule dates are stored. */
  periodFirstDay: Date
  periodLastDay: Date
}

/** Everything the candidates are built from, read once for the period. */
async function loadPeriodData(dates: PeriodDates) {
  const { periodStart, periodEnd, effectivePeriodStart } = dates
  await ensureOperationalDataForDateRange({
    startDate: effectivePeriodStart,
    endDate: periodEnd,
    surface: 'invoices',
  })

  const [
    allJobs,
    existingInvoices,
    clientsWithSchedules,
    pauseSchedules,
    // Parallel, not a transaction: these are four independent reads for a
    // derived view, and $transaction runs them one after another — four
    // serialized round trips to a pooled database instead of one.
  ] = await Promise.all([
    // 1. Fetch ALL jobs in the period (including invoiced ones for detection)
    prisma.job.findMany({
      where: {
        date: { gte: effectivePeriodStart, lte: periodEnd },
      },
      include: {
        location: {
          include: { client: true },
        },
        schedule: {
          include: { recurringAddOnServices: true },
        },
        addOnServices: { where: { clientRate: { gt: 0 } } }, // $0 = cleaner-only extra, not billed
        invoiceLineItems: {
          include: {
            invoice: {
              select: { id: true, invoiceNumber: true, status: true, billingPeriodStart: true, billingPeriodEnd: true },
            },
          },
        },
      },
      orderBy: { date: 'asc' },
    }),

    // 2. Fetch existing invoices that overlap the billing period
    prisma.invoice.findMany({
      where: {
        status: { not: 'VOID' },
        OR: [
          // Match by billing period fields
          {
            billingPeriodStart: { lte: periodEnd },
            billingPeriodEnd: { gte: periodStart },
          },
          // Fallback: match by creation date if no billing period set
          {
            billingPeriodStart: null,
            dateCreated: { gte: periodStart, lte: periodEnd },
          },
        ],
      },
      include: {
        client: true,
        lineItems: { include: { job: true } },
        coverage: true,
      },
    }),

    // 4. Also find clients with active schedules but NO jobs in the period
    //    (might be relevant for flat-rate clients)
    prisma.client.findMany({
      where: {
        isActive: true,
        locations: {
          some: {
            schedules: {
              some: { isActive: true },
            },
          },
        },
      },
      include: {
        locations: {
          include: {
            schedules: {
              where: { isActive: true },
              select: {
                id: true,
                frequency: true,
                daysOfWeek: true,
                monthlyPattern: true,
                customDates: true,
                startDate: true,
                endDate: true,
                cadenceAnchor: true,
                clientPayType: true,
                defaultClientRate: true,
                pauseFrom: true,
                pauseTo: true,
                pauseKind: true,
                recurringAddOnServices: true,
              },
            },
          },
        },
      },
    }),

    // 4. Pauses can create an invoice adjustment even when every clean in
    //    the selected period was removed, so fetch them independently.
    prisma.schedule.findMany({
      where: {
        pauseFrom: { not: null, lte: periodEnd },
        OR: [
          { pauseTo: null },
          { pauseTo: { gte: effectivePeriodStart } },
        ],
      },
      include: {
        location: {
          include: { client: true },
        },
      },
    }),
  ])

  // Index existing invoices by clientId
  const invoicesByClient = new Map<string, typeof existingInvoices>()
  existingInvoices.forEach(inv => {
    const arr = invoicesByClient.get(inv.clientId) || []
    arr.push(inv)
    invoicesByClient.set(inv.clientId, arr)
  })

  // 3. Group jobs by client
  type JobWithRelations = typeof allJobs[0]
  const jobsByClient = new Map<string, JobWithRelations[]>()

  allJobs.forEach(job => {
    const clientId = job.location.client.id
    if (!jobsByClient.has(clientId)) jobsByClient.set(clientId, [])
    jobsByClient.get(clientId)!.push(job)
  })
  pauseSchedules.forEach((schedule) => {
    const clientId = schedule.location.client.id
    if (!jobsByClient.has(clientId)) jobsByClient.set(clientId, [])
  })

  // One query for every client's proration, instead of one per client inside
  // the loop below.
  const prorationByClient = await computeClientProrationBatch(
    [...jobsByClient.keys()],
    periodStart,
    periodEnd,
  )

  // Consumables: a recurring charge rides on every invoice not yet sent, plus
  // any supplies bought on a visit this period. Read once for all clients.
  const consumableRows = await prisma.consumable.findMany({
    where: {
      isActive: true,
      clientId: { in: [...jobsByClient.keys()] },
      OR: [
        { kind: 'RECURRING' },
        { kind: 'ADHOC', date: { gte: periodStart, lte: periodEnd } },
      ],
    },
    select: {
      id: true, kind: true, clientId: true, description: true,
      billAmount: true, paybackAmount: true, isActive: true,
    },
  })
  type ConsumableRow = (typeof consumableRows)[number]
  const asRecord = (r: ConsumableRow) => ({ ...r, kind: r.kind as ConsumableKind })
  const recurringByClient = new Map<string, ReturnType<typeof asRecord>>()
  const adhocByClient = new Map<string, ReturnType<typeof asRecord>[]>()
  for (const row of consumableRows) {
    if (!row.clientId) continue
    if (row.kind === 'RECURRING') recurringByClient.set(row.clientId, asRecord(row))
    else adhocByClient.set(row.clientId, [...(adhocByClient.get(row.clientId) ?? []), asRecord(row)])
  }

  return { existingInvoices, clientsWithSchedules, pauseSchedules, invoicesByClient, jobsByClient, prorationByClient, recurringByClient, adhocByClient }
}

type PeriodData = Awaited<ReturnType<typeof loadPeriodData>>
type JobWithRelations = PeriodData['jobsByClient'] extends Map<string, Array<infer J>> ? J : never
type ClientWithSchedules = PeriodData['clientsWithSchedules'][number]

/** One client's period, as the exception and line item builders need it. */
interface ClientPeriod {
  dates: PeriodDates
  jobs: JobWithRelations[]
  clientWithSchedules: ClientWithSchedules | undefined
  billingType: string
  hasEmail: boolean
  hasExistingActiveInvoice: boolean
  reservedScheduleMonths: Set<string>
  coveredMonth: (scheduleOrGroupId: string, month: string, kind: CoverageKind) => boolean
  uninvoicedJobs: JobWithRelations[]
  skippedJobs: JobWithRelations[]
  recurringJobs: JobWithRelations[]
  oneOffJobs: JobWithRelations[]
  /** The client is invoiced after each clean (Client.invoiceFrequency), not monthly. */
  perVisit: boolean
}

/** What needs a look before the client's invoice goes out. */
function clientExceptions(c: ClientPeriod): CandidateException[] {
  const { periodEnd, effectivePeriodStart, periodFirstDay, periodLastDay } = c.dates
  const { clientWithSchedules, billingType, hasEmail, uninvoicedJobs, skippedJobs, recurringJobs, oneOffJobs } = c
  const exceptions: CandidateException[] = []

  // Skipped cleans
  skippedJobs.forEach(job => {
    const fee = job.cancellationFee ?? 0
    exceptions.push({
      type: 'SKIPPED',
      message: fee > 0
        ? `${format(job.date, 'MMM d')} clean was cancelled — $${fee.toFixed(2)} cancellation fee charged`
        : `${format(job.date, 'MMM d')} clean was skipped`,
      scheduleId: job.scheduleId,
      locationId: job.locationId,
    })
  })

  // One-off jobs (not part of recurring schedule)
  oneOffJobs.forEach(job => {
    if (job.clientRate > 0) {
      exceptions.push({
        type: 'ONE_OFF_JOB',
        message: `One-off job on ${format(job.date, 'MMM d')} — ${job.location.name}`,
        scheduleId: job.scheduleId,
        locationId: job.locationId,
      })
    }
  })

  const recurringJobsBySchedule = new Map<string, typeof recurringJobs>()
  recurringJobs.forEach(job => {
    if (!job.scheduleId) return
    const grouped = recurringJobsBySchedule.get(job.scheduleId) || []
    grouped.push(job)
    recurringJobsBySchedule.set(job.scheduleId, grouped)
  })

  recurringJobsBySchedule.forEach((scheduleJobs, scheduleId) => {
    const schedule = scheduleJobs[0]?.schedule
    if (!schedule) return

    const expectedDates = calculateScheduleDates({
      frequency: schedule.frequency,
      cadenceAnchor: schedule.cadenceAnchor ?? null,
      startDate: schedule.startDate,
      daysOfWeek: schedule.daysOfWeek,
      monthlyPattern: schedule.monthlyPattern,
      customDates: schedule.customDates,
      excludedDates: schedule.excludedDates,
      endDate: schedule.endDate,
    }, periodEnd).filter(date => date >= effectivePeriodStart && date <= periodEnd)

    const expectedKeys = new Set(expectedDates.map(utcDateKey))
    const offPatternJobs = scheduleJobs.filter(job => !expectedKeys.has(utcDateKey(job.date)))

    offPatternJobs.forEach(job => {
      exceptions.push({
        type: 'EXTRA_CLEAN',
        message: `Extra clean on ${formatUtcCalendarDate(job.date)} - ${job.location.name}`,
        scheduleId,
        locationId: job.locationId,
      })
    })

    if (offPatternJobs.length === 0 && scheduleJobs.length > expectedKeys.size) {
      const locationName = scheduleJobs[0]?.location.name || 'this location'
      exceptions.push({
        type: 'EXTRA_CLEAN',
        message: `${locationName} has ${scheduleJobs.length} cleans this period; schedule expected ${expectedKeys.size}.`,
        scheduleId,
        locationId: scheduleJobs[0]?.locationId,
      })
    }
  })

  // One-time add-ons (not recurring)
  uninvoicedJobs.forEach(job => {
    job.addOnServices.forEach(addOn => {
      // Only flag if it's a one-time add-on (not linked to schedule)
      if (!addOn.scheduleId) {
        exceptions.push({
          type: 'ONE_TIME_ADD_ON',
          message: `${addOn.description} add-on on ${format(job.date, 'MMM d')}`,
          scheduleId: job.scheduleId,
          locationId: job.locationId,
        })
      }
    })
  })

  // Price change detection
  recurringJobs.forEach(job => {
    if (job.schedule && job.clientRate !== job.schedule.defaultClientRate) {
      exceptions.push({
        type: 'PRICE_CHANGE',
        message: `${format(job.date, 'MMM d')}: Billed $${job.clientRate} instead of regular $${job.schedule.defaultClientRate}.`,
        scheduleId: job.scheduleId,
        locationId: job.locationId,
      })
    }
  })

  // A flat monthly price that changed partway through this month bills the
  // whole month at the new price (Josh, 2026-09-24). It is rare and not
  // always right, so the month is flagged for a look before it goes out.
  if (billingType === 'FLAT_RATE') {
    for (const location of clientWithSchedules?.locations ?? []) {
      const flatSchedules = location.schedules.filter((schedule) => schedule.clientPayType === 'FLAT_RATE')
      const groupOf = flatBillingGroups(flatSchedules)
      const groups = new Map<string, typeof flatSchedules>()
      flatSchedules.forEach((schedule) => {
        const id = groupOf.get(schedule.id) ?? schedule.id
        groups.set(id, [...(groups.get(id) ?? []), schedule])
      })
      groups.forEach((groupSchedules) => {
        const change = midMonthPriceChange(groupSchedules, periodFirstDay, periodLastDay)
        if (!change) return
        const money = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`
        exceptions.push({
          type: 'PRICE_CHANGE',
          message: `Monthly price changed on ${formatUtcCalendarDate(change.effective)}, ${money(change.from)} to ${money(change.to)}. The whole month is billed at the new price; edit the draft if this month should be different.`,
          scheduleId: intervalForPeriod(groupSchedules, periodFirstDay, periodLastDay).id,
          locationId: location.id,
        })
      })
    }
  }

  // Missing email
  if (!hasEmail) {
    exceptions.push({
      type: 'MISSING_EMAIL',
      message: 'No email address on file — cannot send invoice',
    })
  }

  const seenExceptions = new Set<string>()
  const dedupedExceptions = exceptions.filter((exception) => {
    const key = `${exception.type}:${exception.message}`
    if (seenExceptions.has(key)) return false
    seenExceptions.add(key)
    return true
  })
  return dedupedExceptions
}

/**
 * A flat-rate client: one monthly line per billing group, its recurring
 * add-ons, then one-off visits, one-time add-ons and any proration credit.
 */
function flatRateLineItems(c: ClientPeriod, prorations: PeriodData['prorationByClient'] extends Map<string, infer P> ? P : never) {
  const { periodStart, periodEnd, periodFirstDay, periodLastDay } = c.dates
  const { clientWithSchedules, hasExistingActiveInvoice, reservedScheduleMonths, coveredMonth, uninvoicedJobs, recurringJobs, oneOffJobs } = c
  const lineItems: CandidateLineItem[] = []
  const flatBillingGroupByScheduleId = new Map<string, string>()
  // A pause, or a change made going forward, splits one logical service
  // into several schedule intervals. Link only those continuations;
  // grouping all schedules at a location would under-bill legitimate
  // parallel services.
  const scheduleRates = new Map<string, {
    scheduleId: string
    billingGroupId: string
    locationId: string
    rate: number
    locationName: string
    jobCount: number
    startDate: Date | null
  }>()
  const scheduleAddOns = new Map<string, Array<{ description: string; rate: number; id: string }>>()

  for (const location of clientWithSchedules?.locations ?? []) {
    const flatSchedules = location.schedules
      .filter((schedule) => schedule.clientPayType === 'FLAT_RATE')
      .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())

    // Pause/resume and change-going-forward intervals are one service,
    // billed once a month. See lib/flat-rate-groups.ts.
    flatBillingGroups(flatSchedules).forEach((billingGroupId, scheduleId) => {
      flatBillingGroupByScheduleId.set(scheduleId, billingGroupId)
    })

    const schedulesByBillingGroup = new Map<string, typeof flatSchedules>()
    flatSchedules.forEach((schedule) => {
      const billingGroupId = flatBillingGroupByScheduleId.get(schedule.id) ?? schedule.id
      const grouped = schedulesByBillingGroup.get(billingGroupId) ?? []
      grouped.push(schedule)
      schedulesByBillingGroup.set(billingGroupId, grouped)
    })

    schedulesByBillingGroup.forEach((groupSchedules, billingGroupId) => {
      if (!groupOverlapsPeriod(groupSchedules, periodFirstDay, periodLastDay)) return

      // A month already on an invoice is not billable again. The monthly
      // line is built from the SCHEDULES rather than from uninvoiced
      // work, so it came back whatever had already been billed · the row
      // then had "remaining work", which outranks "already sent", and a
      // flat-rate client stayed READY after their month had gone out.
      // Sending again re-emailed the same invoice.
      const periodMonthKey = format(periodStart, 'yyyy-MM')
      const alreadyInvoiced = coveredMonth(billingGroupId, periodMonthKey, 'FLAT_MONTH') ||
        groupSchedules.some((schedule) =>
          reservedScheduleMonths.has(`${schedule.id}:${periodMonthKey}`)
        )
      if (alreadyInvoiced) return

      // The terms in force this month: after a mid-month price change,
      // the new price for the whole month; before it, the old price.
      const representative = intervalForPeriod(groupSchedules, periodFirstDay, periodLastDay)
      const firstIntervalStart = groupSchedules
        .map((schedule) => schedule.startDate)
        .reduce((earliest, current) => current < earliest ? current : earliest)

      scheduleRates.set(billingGroupId, {
        scheduleId: representative.id,
        billingGroupId,
        locationId: location.id,
        rate: representative.defaultClientRate,
        locationName: location.name,
        jobCount: 0,
        startDate: firstIntervalStart,
      })

      if (representative.recurringAddOnServices.length > 0) {
        scheduleAddOns.set(
          billingGroupId,
          representative.recurringAddOnServices.map((addOn) => ({
            description: addOn.description,
            rate: addOn.clientRate,
            id: addOn.id,
          })),
        )
      }
    })
  }

  recurringJobs.forEach(job => {
    if (!job.scheduleId) return
    const billingGroupId = flatBillingGroupByScheduleId.get(job.scheduleId) ?? job.scheduleId
    flatBillingGroupByScheduleId.set(job.scheduleId, billingGroupId)
    // A month already billed is not rebuilt from a clean added later.
    if (coveredMonth(billingGroupId, format(job.date, 'yyyy-MM'), 'FLAT_MONTH')) return
    if (!scheduleRates.has(billingGroupId)) {
      scheduleRates.set(billingGroupId, {
        scheduleId: job.scheduleId,
        billingGroupId,
        locationId: job.locationId,
        rate: job.schedule?.defaultClientRate ?? job.clientRate ?? 0,
        locationName: job.location.name,
        jobCount: 0,
        startDate: job.schedule?.startDate ?? null,
      })
      // Recurring add-ons (once per schedule per month)
      const recurring = job.schedule?.recurringAddOnServices || []
      if (recurring.length > 0) {
        scheduleAddOns.set(
          billingGroupId,
          recurring.map(a => ({ description: a.description, rate: a.clientRate, id: a.id }))
        )
      }
    }
    const entry = scheduleRates.get(billingGroupId)
    if (!entry) return
    entry.jobCount++
  })

  scheduleRates.forEach((info, billingGroupId) => {
    const effectiveStart = info.startDate && info.startDate > periodStart ? info.startDate : periodStart
    const startLabel = info.startDate && info.startDate > periodStart
      ? formatUtcCalendarDate(effectiveStart)
      : format(periodStart, 'MMM d')
    const periodLabel = `${startLabel} – ${format(periodEnd, 'MMM d, yyyy')}`
    lineItems.push({
      description: `Monthly Cleaning — ${info.locationName} — ${periodLabel}`,
      quantity: 1,
      price: info.rate,
      sourceType: 'FLAT_RATE',
      sourceId: info.scheduleId,
      scheduleId: info.scheduleId,
      billingGroupId,
      locationId: info.locationId,
      locationName: info.locationName,
    })

    // Recurring add-ons
    const addOns = scheduleAddOns.get(billingGroupId) || []
    addOns.forEach(addOn => {
      lineItems.push({
        description: recurringLineDescription(addOn.description),
        quantity: 1,
        price: addOn.rate,
        sourceType: 'RECURRING_ADD_ON',
        sourceId: addOn.id,
        scheduleId: info.scheduleId,
        billingGroupId,
        locationId: info.locationId,
        locationName: info.locationName,
      })
    })
  })

  // One-off jobs
  oneOffJobs.forEach(job => {
    if (job.clientRate > 0) {
      lineItems.push({
        description: `Additional Service — ${job.location.name} — ${format(job.date, 'MMM d')}`,
        quantity: 1,
        price: job.clientRate,
        sourceType: 'JOB',
        sourceId: job.id,
        jobId: job.id,
        locationId: job.locationId,
        locationName: job.location.name,
      })
    }
  })

  // One-time add-ons
  uninvoicedJobs.forEach(job => {
    job.addOnServices.forEach(addOn => {
      if (!addOn.scheduleId) {
        lineItems.push({
          description: `${addOn.description} — ${format(job.date, 'MMM d')}`,
          quantity: 1,
          price: addOn.clientRate,
          sourceType: 'ADD_ON',
          sourceId: addOn.id,
          jobId: job.id,
          locationId: job.locationId,
          locationName: job.location.name,
        })
      }
    })
  })

  // Proration credit for flat-rate cleans missed this month (e.g. a pause).
  // Only on fresh candidates — never retro-adjust an existing invoice.
  if (!hasExistingActiveInvoice && lineItems.length > 0) {
      for (const p of prorations) {
      lineItems.push({
        description: `Proration credit — ${p.missed} missed clean${p.missed === 1 ? '' : 's'} (${p.locationName})`,
        quantity: 1,
        price: -p.credit,
        sourceType: 'PRORATION',
        scheduleId: p.scheduleId,
        billingGroupId: flatBillingGroupByScheduleId.get(p.scheduleId) ?? p.scheduleId,
        locationId: p.locationId,
        locationName: p.locationName,
      })
    }
  }
  return { lineItems, flatBillingGroupByScheduleId }
}

/** A per-clean client: each visit and its add-ons, then recurring add-ons once a month. */
function perCleanLineItems(c: ClientPeriod): CandidateLineItem[] {
  const { periodStart } = c.dates
  const { jobs, coveredMonth, uninvoicedJobs } = c
  const lineItems: CandidateLineItem[] = []
  uninvoicedJobs.forEach(job => {
    lineItems.push({
      description: `Cleaning Services — ${job.location.name} — ${format(job.date, 'MMM d')}`,
      quantity: 1,
      price: job.clientRate,
      sourceType: 'JOB',
      sourceId: job.id,
      jobId: job.id,
      scheduleId: job.scheduleId || undefined,
      locationId: job.locationId,
      locationName: job.location.name,
    })

    // Add-on services for this job
    job.addOnServices.forEach(addOn => {
      lineItems.push({
        description: addOn.description,
        quantity: 1,
        price: addOn.clientRate,
        sourceType: 'ADD_ON',
        sourceId: addOn.id,
        jobId: job.id,
        scheduleId: job.scheduleId || undefined,
        locationId: job.locationId,
        locationName: job.location.name,
      })
    })
  })

  // Invoiced after each clean: a schedule's standing extras ride on every
  // visit's invoice (Josh's Hyena invoices: "Laundry of Towels"), carrying the
  // visit, so that invoice reserves them and no month is marked covered.
  if (c.perVisit) {
    uninvoicedJobs.forEach(job => {
      if (!job.scheduleId || !job.schedule || job.schedule.clientPayType === 'FLAT_RATE') return
      job.schedule.recurringAddOnServices.filter(addOn => addOn.isRecurring).forEach(addOn => {
        lineItems.push({
          description: addOn.description,
          quantity: 1,
          price: addOn.clientRate,
          sourceType: 'RECURRING_ADD_ON',
          sourceId: addOn.id,
          jobId: job.id,
          scheduleId: job.scheduleId!,
          locationId: job.locationId,
          locationName: job.location.name,
        })
      })
    })
    return lineItems
  }

  // A per-clean schedule's recurring add-ons, once for the month, as a
  // flat-rate schedule's are. They were never billed here, while the
  // dashboard counted them as revenue and the cleaner was paid for them
  // (audit #4). Not again once an invoice covers them.
  const monthKey = format(periodStart, 'yyyy-MM')
  const perCleanSchedules = new Map<string, JobWithRelations>()
  jobs.forEach(job => {
    if (!job.scheduleId || job.status === 'CANCELLED' || !job.schedule) return
    if (job.schedule.clientPayType === 'FLAT_RATE') return
    if (!perCleanSchedules.has(job.scheduleId)) perCleanSchedules.set(job.scheduleId, job)
  })
  perCleanSchedules.forEach((job, scheduleId) => {
    if (coveredMonth(scheduleId, monthKey, 'RECURRING_ADD_ONS')) return
    const recurring = (job.schedule?.recurringAddOnServices || []).filter(addOn => addOn.isRecurring)
    recurring.forEach(addOn => {
      lineItems.push({
        description: recurringLineDescription(addOn.description),
        quantity: 1,
        price: addOn.clientRate,
        sourceType: 'RECURRING_ADD_ON',
        sourceId: addOn.id,
        scheduleId,
        locationId: job.locationId,
        locationName: job.location.name,
      })
    })
  })
  return lineItems
}

/**
 * One client's candidates for the period: usually one, one per location when
 * locations have different flat prices, none when there is nothing to bill.
 * `representedInvoiceId` is the existing invoice the candidate stands for.
 */
function clientCandidates(data: PeriodData, dates: PeriodDates, clientId: string, jobs: JobWithRelations[]): { candidates: Candidate[]; representedInvoiceId?: string } {
  const { clientsWithSchedules, pauseSchedules, invoicesByClient, prorationByClient, recurringByClient, adhocByClient } = data
  const { periodStart, periodEnd, effectivePeriodStart } = dates
  const candidates: Candidate[] = []
  const clientWithSchedules = clientsWithSchedules.find((candidate) => candidate.id === clientId)
  const client = jobs[0]?.location.client ?? clientWithSchedules
  if (!client) return { candidates: [] }
  const clientPauseSchedules = pauseSchedules.filter(
    (schedule) => schedule.location.client.id === clientId,
  )
  const clientInvoices = invoicesByClient.get(clientId) || []

  // Determine billing type from schedule or client
  const firstScheduleJob = jobs.find(j => j.scheduleId)
  const firstConfiguredSchedule = clientWithSchedules?.locations
    .flatMap((location) => location.schedules)[0]
  const billingType = firstScheduleJob?.schedule?.clientPayType
    || clientPauseSchedules[0]?.clientPayType
    || firstConfiguredSchedule?.clientPayType
    || client.billingType
    || 'PER_CLEAN'

  const hasEmail = !!(client.invoicingEmail || client.communicationEmail)

  // Check for existing invoices
  const existingDraft = clientInvoices.find(i => i.status === 'DRAFT')
  const existingSent = clientInvoices.find(i => i.status === 'SENT')
  const existingPaid = clientInvoices.find(i => i.status === 'PAID')
  const hasExistingActiveInvoice = clientInvoices.some(i => i.status !== 'VOID')
  const reservedJobIds = new Set<string>()
  const reservedScheduleMonths = new Set<string>()
  clientInvoices.forEach(invoice => {
    invoice.lineItems.forEach(item => {
      if (item.jobId) reservedJobIds.add(item.jobId)
      if (billingType === 'FLAT_RATE' && item.job?.scheduleId) {
        reservedScheduleMonths.add(`${item.job.scheduleId}:${format(item.job.date, 'yyyy-MM')}`)
      }
    })
  })
  // Monthly charges an invoice already bills (lib/invoice-coverage.ts): a
  // flat service's month, a schedule's recurring add-ons for a month.
  const coveredKeys = new Set<string>()
  clientInvoices.forEach(invoice => {
    invoice.coverage.forEach(entry => coveredKeys.add(`${entry.scheduleId}:${entry.month}:${entry.kind}`))
  })
  const coveredMonth = (scheduleOrGroupId: string, month: string, kind: CoverageKind) =>
    coveredKeys.has(`${scheduleOrGroupId}:${month}:${kind}`)

  const isReservedByInvoice = (job: JobWithRelations) => (
    reservedJobIds.has(job.id) ||
    (job.scheduleId ? reservedScheduleMonths.has(`${job.scheduleId}:${format(job.date, 'yyyy-MM')}`) : false)
  )

  // Separate jobs by type
  const uninvoicedJobs = jobs.filter(j => !j.invoiced && !isReservedByInvoice(j) && j.status !== 'CANCELLED')
  const manuallyMarkedJobs = hasExistingActiveInvoice
    ? []
    : jobs.filter(job =>
        job.invoiced &&
        job.status !== 'CANCELLED' &&
        !job.invoiceLineItems.some(item => item.invoice.status !== 'VOID')
      )
  const skippedJobs = jobs.filter(j => j.status === 'CANCELLED' && jobMatchesScheduleDay(j))
  const recurringJobs = uninvoicedJobs.filter(j => j.scheduleId)
  const oneOffJobs = uninvoicedJobs.filter(j => !j.scheduleId)

  const perVisit = client.invoiceFrequency === 'AFTER_EACH_CLEAN' && billingType !== 'FLAT_RATE'
  const period: ClientPeriod = {
    dates, jobs, clientWithSchedules, billingType, hasEmail, hasExistingActiveInvoice,
    reservedScheduleMonths, coveredMonth, uninvoicedJobs, skippedJobs, recurringJobs, oneOffJobs, perVisit,
  }
  const dedupedExceptions = clientExceptions(period)

  // Build line items
  const flat = billingType === 'FLAT_RATE' ? flatRateLineItems(period, prorationByClient.get(clientId) ?? []) : null
  const lineItems: CandidateLineItem[] = flat ? flat.lineItems : perCleanLineItems(period)
  const flatBillingGroupByScheduleId = flat ? flat.flatBillingGroupByScheduleId : new Map<string, string>()

  // Explicit pause adjustments are only needed for:
  // - per-clean schedules billed at full rate while paused
  // - flat-rate schedules reduced by days or a custom amount
  // Visit-based flat-rate credits are computed from real missing jobs above.
  // Never append an adjustment after an invoice for this period exists.
  if (!hasExistingActiveInvoice) {
    for (const pauseSchedule of clientPauseSchedules) {
      const adjustment = computePauseInvoiceAdjustment(
        pauseSchedule,
        effectivePeriodStart,
        periodEnd,
      )
      if (!adjustment) continue

      lineItems.push({
        description: adjustment.description,
        quantity: 1,
        price: adjustment.amount,
        sourceType: 'PAUSE_ADJUSTMENT',
        sourceId: pauseSchedule.id,
        scheduleId: adjustment.scheduleId,
        billingGroupId: flatBillingGroupByScheduleId.get(adjustment.scheduleId)
          ?? adjustment.scheduleId,
        locationId: adjustment.locationId,
        locationName: adjustment.locationName,
      })
    }
  }

  // Cancellation fees: a cancelled clean carrying a fee bills that fee as a
  // line item on the client's regular invoice (not a separate invoice).
  // Reserved by jobId once invoiced, so it never double-bills.
  jobs.forEach(job => {
    // A skipped clean's credit, the amount Josh chose on it (week 3 item 3).
    const credit = job.clientCredit ?? 0
    if (credit > 0 && !reservedJobIds.has(job.id)) {
      lineItems.push({
        description: `Credit for skipped clean — ${job.location.name} — ${format(job.date, 'MMM d')}`,
        quantity: 1,
        price: -credit,
        sourceType: 'CANCELLATION_FEE',
        sourceId: job.id,
        jobId: job.id,
        scheduleId: job.scheduleId || undefined,
        locationId: job.locationId,
        locationName: job.location.name,
      })
    }
    const fee = job.cancellationFee ?? 0
    if (job.status !== 'CANCELLED' || fee <= 0 || reservedJobIds.has(job.id)) return
    lineItems.push({
      description: `Cancellation fee — ${job.location.name} — ${format(job.date, 'MMM d')}`,
      quantity: 1,
      price: fee,
      sourceType: 'CANCELLATION_FEE',
      sourceId: job.id,
      jobId: job.id,
      scheduleId: job.scheduleId || undefined,
      locationId: job.locationId,
      locationName: job.location.name,
    })
  })

  // Consumables. `consumableLinesFor` returns null for an invoice already
  // sent or paid, which means "leave it exactly as it is" — the amount in
  // force when it went out stays stamped on it.
  const consumableLines = consumableLinesFor(
    existingPaid ? 'PAID' : existingSent ? 'SENT' : 'DRAFT',
    recurringByClient.get(clientId) ?? null,
    adhocByClient.get(clientId) ?? [],
  )
  if (consumableLines) {
    for (const line of consumableLines) {
      lineItems.push({
        description: line.label,
        quantity: 1,
        price: line.amount,
        sourceType: 'CONSUMABLE',
        sourceId: line.consumableId,
      })
    }
  }

  // Summed in the order the lines were added, as the running total was.
  const total = lineItems.reduce((sum, item) => sum + item.price, 0)

  // Build schedule summary
  const schedules = clientWithSchedules?.locations.flatMap(l => l.schedules) || []
  const freqLabels: Record<string, string> = {
    'WEEKLY': 'Weekly',
    'BI_WEEKLY': 'Bi-weekly',
    'MONTHLY': 'Monthly',
    '2X_MONTHLY': '2x/month',
    '2X_WEEKLY': '2x/week',
    '3X_WEEKLY': '3x/week',
  }
  const scheduleLabels = Array.from(new Set(
    schedules.map(s => freqLabels[s.frequency] || s.frequency),
  ))
  const scheduleSummary = scheduleLabels.length > 0
    ? scheduleLabels.join(', ')
    : 'No active schedule'

  // Determine status
  let status: Candidate['status'] = 'READY'
  let existingInvoiceId: string | undefined
  let existingInvoiceNumber: string | undefined
  let existingInvoiceStatus: string | undefined
  const existingInvoice = existingPaid || existingSent || existingDraft
  const hasRemainingWork = lineItems.length > 0

  if (hasRemainingWork) {
    status = dedupedExceptions.length > 0 ? 'NEEDS_ATTENTION' : 'READY'
  } else if (existingPaid) {
    status = 'PAID'
    existingInvoiceId = existingPaid.id
    existingInvoiceNumber = existingPaid.invoiceNumber
    existingInvoiceStatus = 'PAID'
  } else if (existingSent) {
    status = 'SENT'
    existingInvoiceId = existingSent.id
    existingInvoiceNumber = existingSent.invoiceNumber
    existingInvoiceStatus = 'SENT'
  } else if (existingDraft) {
    status = 'DRAFT_EXISTS'
    existingInvoiceId = existingDraft.id
    existingInvoiceNumber = existingDraft.invoiceNumber
    existingInvoiceStatus = 'DRAFT'
  } else if (dedupedExceptions.length > 0) {
    status = 'NEEDS_ATTENTION'
  }

  // Only include if there's something to invoice (line items or existing invoice)
  if (lineItems.length > 0 || existingInvoiceId) {
    const flatRateScheduleItems = billingType === 'FLAT_RATE'
      ? lineItems.filter(item => item.sourceType === 'FLAT_RATE' && item.billingGroupId)
      : []

    // Locations at different flat prices are billed separately (Dordick:
    // Beverly Hills and DTLA). A $0 location is covered by another's
    // price, not a price of its own: counting it made Everybody Gym three
    // invoices, two of them $0 (Josh, Nov 18). It joins the priced line,
    // as on Josh's own invoice ("Sibling LA, Everybody Gym LA, Everybody
    // Gym Long Beach"), and its visits stay on the one invoice.
    const pricedFlatItems = flatRateScheduleItems.filter(item => item.price > 0)
    const uniqueFlatRates = new Set(pricedFlatItems.map(item => item.price))
    const shouldSplitFlatRateByLocation = pricedFlatItems.length > 1 && uniqueFlatRates.size > 1
    const zeroFlatItems = flatRateScheduleItems.filter(item => item.price === 0)
    if (!shouldSplitFlatRateByLocation && pricedFlatItems.length === 1 && zeroFlatItems.length > 0) {
      const main = pricedFlatItems[0]
      const names = [main.locationName, ...zeroFlatItems.map(item => item.locationName)].filter(Boolean)
      if (main.locationName) main.description = main.description.replace(`— ${main.locationName} —`, `— ${names.join(', ')} —`)
      for (const item of zeroFlatItems) lineItems.splice(lineItems.indexOf(item), 1)
    }

    if (!existingInvoiceId && shouldSplitFlatRateByLocation) {
      // Every line lands on exactly one of the location invoices (week 3 item
      // 4). Each used to keep only its own service's visits, so supplies, a
      // skip credit or fee (a cancelled visit) and a one-off clean were on
      // neither. A visit's line goes with its service, else its location;
      // anything tied to no visit rides on the first invoice.
      const groupIds = flatRateScheduleItems.map(item => item.billingGroupId!)
      const groupOfSchedule = (id: string | null | undefined) => {
        const group = id ? flatBillingGroupByScheduleId.get(id) ?? id : null
        return group && groupIds.includes(group) ? group : null
      }
      const groupOfJob = (jobId: string) => {
        const job = jobs.find(j => j.id === jobId)
        if (!job) return null
        return groupOfSchedule(job.scheduleId)
          ?? flatRateScheduleItems.find(item => item.locationId === job.locationId)?.billingGroupId
          ?? null
      }
      const groupOfLine = (item: CandidateLineItem) =>
        (item.billingGroupId && groupIds.includes(item.billingGroupId) ? item.billingGroupId : null)
        ?? (item.jobId ? groupOfJob(item.jobId) : null)
        ?? groupOfSchedule(item.scheduleId)
        ?? groupIds[0]
      flatRateScheduleItems.forEach((scheduleItem) => {
        const locationId = scheduleItem.locationId!
        const scheduleId = scheduleItem.scheduleId!
        const billingGroupId = scheduleItem.billingGroupId!
        const scheduleJobs = uninvoicedJobs.filter((job) => (groupOfJob(job.id) ?? groupIds[0]) === billingGroupId)
        const scopedLineItems = lineItems.filter(item => groupOfLine(item) === billingGroupId)
        const scopedExceptions = dedupedExceptions.filter(exception =>
          !exception.locationId || exception.locationId === locationId
        )
        const scopedTotal = scopedLineItems.reduce((sum, item) => sum + item.price, 0)
        const locationLabel = scheduleItem.locationName
          ? ` - ${compactLocationName(client.name, scheduleItem.locationName)}`
          : ''

        candidates.push({
          candidateId: `${clientId}:${billingGroupId}`,
          clientId,
          clientName: `${client.name}${locationLabel}`,
          billingType,
          status: scopedExceptions.length > 0 ? 'NEEDS_ATTENTION' : 'READY',
          scheduleSummary,
          lineItems: scopedLineItems,
          exceptions: scopedExceptions,
          // To the cent: a credit to the cent left float noise
          // ($333.33000000000004), and a payment of $333.33 would leave it owing.
          total: roundCurrency(scopedTotal),
          existingInvoiceId,
          existingInvoiceNumber,
          existingInvoiceStatus,
          jobCount: scheduleJobs.length,
          completedCount: scheduleJobs.filter(j => hasHappened(j)).length,
          hasEmail,
          jobIds: scheduleJobs.map(job => job.id),
        })
      })
    } else if (perVisit && !existingInvoiceId) {
      // After each clean: one invoice per visit once its day has come, dated
      // that day. shortcut: lines tied to no visit (supplies, a pause
      // adjustment) ride on the latest visit's invoice; give them a month
      // invoice of their own if an after-each-clean client ever has them.
      const today = businessTodayKey()
      const due = [...new Set(lineItems.flatMap(item => (item.jobId ? [item.jobId] : [])))]
        .map(jobId => jobs.find(j => j.id === jobId))
        .filter((visit): visit is JobWithRelations => !!visit && utcDateKey(visit.date) <= today)
        .sort((a, b) => a.date.getTime() - b.date.getTime())
      const loose = lineItems.filter(item => !item.jobId)
      due.forEach((visit, i) => {
        const visitLines = [...lineItems.filter(item => item.jobId === visit.id), ...(i === due.length - 1 ? loose : [])]
        const visitExceptions = dedupedExceptions.filter(exception => exception.type === 'MISSING_EMAIL')
        candidates.push({
          candidateId: `${clientId}:visit:${visit.id}`,
          clientId,
          clientName: `${client.name} - ${formatUtcCalendarDate(visit.date)}`,
          billingType,
          status: visitExceptions.length > 0 ? 'NEEDS_ATTENTION' : 'READY',
          scheduleSummary,
          lineItems: visitLines,
          exceptions: visitExceptions,
          total: roundCurrency(visitLines.reduce((sum, item) => sum + item.price, 0)),
          jobCount: 1,
          completedCount: hasHappened(visit) ? 1 : 0,
          hasEmail,
          jobIds: [visit.id],
          period: utcDateKey(visit.date),
        })
      })
    } else {
      candidates.push({
        candidateId: existingInvoiceId || clientId,
        clientId,
        clientName: client.name,
        billingType,
        status,
        scheduleSummary,
        lineItems,
        exceptions: dedupedExceptions,
        total: existingInvoiceId ? Number(existingInvoice?.totalAmount || total) : roundCurrency(total),
        existingInvoiceId,
        existingInvoiceNumber,
        existingInvoiceStatus,
        jobCount: uninvoicedJobs.length,
        completedCount: uninvoicedJobs.filter(j => hasHappened(j)).length,
        hasEmail,
        jobIds: uninvoicedJobs.map(job => job.id),
      })
    }
  } else if (manuallyMarkedJobs.length > 0) {
    candidates.push({
      candidateId: `manual:${clientId}:${periodStart.toISOString().slice(0, 10)}`,
      clientId,
      clientName: client.name,
      billingType,
      status: 'DRAFT_EXISTS',
      scheduleSummary,
      lineItems: manuallyMarkedJobs.map(job => ({
        description: `Marked invoiced — ${job.location.name} — ${format(job.date, 'MMM d')}`,
        quantity: 1,
        price: job.clientRate,
        sourceType: 'JOB',
        sourceId: job.id,
        jobId: job.id,
        scheduleId: job.scheduleId || undefined,
        locationId: job.locationId,
        locationName: job.location.name,
      })),
      exceptions: [],
      total: manuallyMarkedJobs.reduce((sum, job) => {
        const addOns = job.addOnServices.reduce((addOnSum, addOn) => addOnSum + addOn.clientRate, 0)
        return sum + job.clientRate + addOns
      }, 0),
      existingInvoiceStatus: 'MARKED_INVOICED',
      jobCount: manuallyMarkedJobs.length,
      completedCount: manuallyMarkedJobs.filter(j => hasHappened(j)).length,
      hasEmail,
      jobIds: manuallyMarkedJobs.map(job => job.id),
    })
  }
  return { candidates, representedInvoiceId: existingInvoiceId }
}

/** The invoice candidates for a period, as GET /api/invoices/candidates returns them. */
export interface DraftOutdated { draftTotal: number; currentTotal: number }

const money = (n: number) => `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
export const draftOutdatedMessage = (o: DraftOutdated) =>
  `This draft was prepared at ${money(o.draftTotal)}; the month now comes to ${money(o.currentTotal)}. Delete the draft and prepare it again before sending.`

/**
 * Drafts prepared early that no longer match their month (week 3 item 8).
 *
 * Some changes reach an unsent draft on their own (a visit's price, a
 * cancelled clean, a new add-on); others cannot (a new one-off clean, a skip
 * credit, a break, a cancellation fee, a review credit added later). So each
 * client month with one draft, and nothing sent or paid, is built again as if
 * the draft did not exist, review credits included; a different total flags it.
 * In memory, from the data already loaded, plus one query for the credits.
 */
async function outdatedDrafts(data: PeriodData, dates: PeriodDates, monthKey: string): Promise<Map<string, DraftOutdated>> {
  const out = new Map<string, DraftOutdated>()
  const drafted = [...data.invoicesByClient].flatMap(([clientId, invoices]) => {
    const drafts = invoices.filter(i => i.status === 'DRAFT' && i.billingPeriodStart)
    return drafts.length === 1 && invoices.length === 1 && data.jobsByClient.has(clientId)
      ? [{ clientId, draft: drafts[0] }] : []
  })
  if (drafted.length === 0) return out
  const credits = await prisma.invoiceAdjustment.findMany({
    where: { period: monthKey, clientId: { in: drafted.map(d => d.clientId) } },
    select: { candidateId: true, amount: true },
  })
  for (const { clientId, draft } of drafted) {
    const jobs = data.jobsByClient.get(clientId) ?? []
    // One invoice per visit is not a month's draft.
    if (jobs[0]?.location.client.invoiceFrequency === 'AFTER_EACH_CLEAN') continue
    const freed = jobs.map(job => {
      const kept = job.invoiceLineItems.filter(line => line.invoice.id !== draft.id)
      return kept.length === job.invoiceLineItems.length
        ? job
        : { ...job, invoiceLineItems: kept, invoiced: kept.some(line => line.invoice.status !== 'VOID') }
    })
    const withoutDraft = { ...data, invoicesByClient: new Map(data.invoicesByClient).set(clientId, []) }
    const fresh = clientCandidates(withoutDraft, dates, clientId, freed).candidates
      .filter(c => c.status === 'READY' || c.status === 'NEEDS_ATTENTION')
    // The month's invoice for the same locations as the draft: a client whose
    // locations bill separately (Dordick) has one per price, and a draft of
    // one is not out of date because the other is not drafted yet.
    const locationOf = new Map(jobs.map(job => [job.id, job.locationId]))
    // From the lines as well as the visits: a flat month's line carries its
    // location, while its visits stay marked billed by the draft.
    const keyOf = (c: Candidate) => invoiceCandidateKey(monthKey, [
      ...c.lineItems.map(li => li.locationId ?? (li.jobId ? locationOf.get(li.jobId) : undefined) ?? ''),
      ...c.jobIds.map(id => locationOf.get(id) ?? ''),
    ])
    const same = draft.candidateKey
      ? fresh.filter(c => keyOf(c) === draft.candidateKey)
      : fresh.length === 1 ? fresh : []
    if (same.length === 0) continue
    const sameIds = new Set(same.map(c => c.candidateId))
    const currentTotal = Math.round((
      same.reduce((sum, c) => sum + c.total, 0) +
      credits.filter(c => sameIds.has(c.candidateId)).reduce((sum, c) => sum + c.amount, 0)
    ) * 100) / 100
    if (Math.abs(currentTotal - draft.totalAmount) > 0.005) out.set(draft.id, { draftTotal: draft.totalAmount, currentTotal })
  }
  return out
}

export async function invoiceCandidates({ startParam, endParam, periodStart, periodEnd }: {
  startParam: string
  endParam: string
  periodStart: Date
  periodEnd: Date
}) {
  const billingStartDate = await getBillingStartDate()
  const effectivePeriodStart = billingStartDate && billingStartDate > periodStart ? billingStartDate : periodStart
  // The same period as calendar days at noon UTC, the way schedule dates are
  // stored, so flat-rate interval checks do not depend on the server's zone.
  const noonUtc = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12, 0, 0))
  const periodLastDay = new Date(`${endParam}T12:00:00.000Z`)
  const periodFirstDayRaw = new Date(`${startParam}T12:00:00.000Z`)
  const periodFirstDay = billingStartDate && noonUtc(billingStartDate) > periodFirstDayRaw
    ? noonUtc(billingStartDate)
    : periodFirstDayRaw
  const currentMonthStart = startOfMonth(businessNow())
  const olderWorkCutoff = periodStart < currentMonthStart ? periodStart : currentMonthStart
  const dates: PeriodDates = { periodStart, periodEnd, effectivePeriodStart, periodFirstDay, periodLastDay }

  const data = await loadPeriodData(dates)
  const { existingInvoices } = data

  const candidates: Candidate[] = []
  const representedInvoiceIds = new Set<string>()
  for (const [clientId, jobs] of data.jobsByClient) {
    const built = clientCandidates(data, dates, clientId, jobs)
    candidates.push(...built.candidates)
    if (built.representedInvoiceId) representedInvoiceIds.add(built.representedInvoiceId)
  }

  // Also add existing invoices that are not already represented above. This
  // lets partial invoices and remaining uninvoiced work show side by side.
  existingInvoices.forEach(inv => {
    if (representedInvoiceIds.has(inv.id)) return
    representedInvoiceIds.add(inv.id)

    let status: Candidate['status'] = 'DRAFT_EXISTS'
    if (inv.status === 'PAID') status = 'PAID'
    else if (inv.status === 'SENT') status = 'SENT'

    candidates.push({
      candidateId: inv.id,
      clientId: inv.clientId,
      clientName: inv.client.name,
      billingType: inv.client.billingType || 'PER_CLEAN',
      status,
      scheduleSummary: '',
      // The invoice's own lines, not an empty list. They are already loaded
      // (the `jobIds` below reads them). Left empty, the review preview fell
      // back to a single "Cleaning services" row while the PDF showed the
      // real breakdown · the pane titled "What your client receives" showing
      // something the client does not receive.
      lineItems: inv.lineItems.map((item): CandidateLineItem => ({
        description: item.description,
        quantity: 1,
        price: item.amount,
        sourceType: item.addOnServiceId ? 'ADD_ON' : item.jobId ? 'JOB' : 'FLAT_RATE',
        ...(item.jobId ? { jobId: item.jobId } : {}),
      })),
      exceptions: [],
      total: inv.totalAmount,
      existingInvoiceId: inv.id,
      existingInvoiceNumber: inv.invoiceNumber,
      existingInvoiceStatus: inv.status,
      jobCount: 0,
      completedCount: 0,
      hasEmail: !!(inv.client.invoicingEmail || inv.client.communicationEmail),
      jobIds: inv.lineItems.map(item => item.jobId).filter(Boolean) as string[],
    })
  })

  // 6. Check for older uninvoiced work (outside the selected period)
  const [olderUninvoicedCount, olderJobs] = await Promise.all([
    prisma.job.count({
      where: {
        invoiced: false,
        status: { not: 'CANCELLED' },
        date: {
          lt: olderWorkCutoff,
          ...(billingStartDate ? { gte: billingStartDate } : {}),
        },
      },
    }),
    prisma.job.findMany({
      where: {
        invoiced: false,
        status: { not: 'CANCELLED' },
        date: {
          lt: olderWorkCutoff,
          ...(billingStartDate ? { gte: billingStartDate } : {}),
        },
      },
      select: { date: true },
      distinct: ['date'],
      orderBy: { date: 'asc' },
    }),
  ])

  // Get the months with older uninvoiced work
  let olderMonths: string[] = []
  if (olderUninvoicedCount > 0) {
    const months = new Set<string>()
    olderJobs.forEach(j => months.add(format(j.date, 'yyyy-MM')))
    olderMonths = Array.from(months)
  }

  // A draft prepared early that its month no longer matches says so.
  const monthKey = startParam.slice(0, 7) === endParam.slice(0, 7) ? startParam.slice(0, 7) : null
  if (monthKey) {
    const outdated = await outdatedDrafts(data, dates, monthKey)
    for (const c of candidates) {
      const o = c.status === 'DRAFT_EXISTS' && c.existingInvoiceId ? outdated.get(c.existingInvoiceId) : undefined
      if (!o) continue
      c.draftOutdated = o
      c.exceptions = [...c.exceptions, { type: 'DRAFT_OUTDATED', message: draftOutdatedMessage(o) }]
    }
  }

  // Sort candidates: NEEDS_ATTENTION first, then READY, then DRAFT_EXISTS, SENT, PAID
  const statusPriority: Record<string, number> = {
    'NEEDS_ATTENTION': 0,
    'READY': 1,
    'DRAFT_EXISTS': 2,
    'SENT': 3,
    'PAID': 4,
  }
  candidates.sort((a, b) => {
    const pa = statusPriority[a.status] ?? 99
    const pb = statusPriority[b.status] ?? 99
    if (pa !== pb) return pa - pb
    return a.clientName.localeCompare(b.clientName)
  })

  // Compute summary stats
  const readyCount = candidates.filter(c => c.status === 'READY').length
  const attentionCount = candidates.filter(c => c.status === 'NEEDS_ATTENTION').length
  const draftCount = candidates.filter(c => c.status === 'DRAFT_EXISTS').length
  const sentCount = candidates.filter(c => c.status === 'SENT').length
  const paidCount = candidates.filter(c => c.status === 'PAID').length
  const readyTotal = candidates
    .filter(c => c.status === 'READY' || c.status === 'NEEDS_ATTENTION')
    .reduce((sum, c) => sum + c.total, 0)

  return {
    candidates,
    period: {
      start: startParam,
      end: endParam,
    },
    stats: {
      readyCount,
      attentionCount,
      draftCount,
      sentCount,
      paidCount,
      readyTotal,
      totalCandidates: candidates.length,
    },
    olderUninvoiced: {
      count: olderUninvoicedCount,
      months: olderMonths,
    },
  }
}
