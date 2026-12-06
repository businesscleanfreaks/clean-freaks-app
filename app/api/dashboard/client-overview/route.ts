import { NextRequest, NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { format } from "date-fns"
import { formatFrequency, formatPayType, getAvgOccurrencesPerMonth } from "@/lib/frequency-utils"
import { logger } from "@/lib/logger"
import { handleApiError } from "@/lib/api-error-handler"
import { requireAuth } from "@/lib/auth"
import { businessNow } from "@/lib/business-time"
import { type ProjectableSchedule } from "@/lib/schedule-projection"
import { getAverageScheduleOccurrencesPerMonth } from "@/lib/schedule-averages"
import { getPrimaryScheduleForDisplay, getScheduleLifecycle, sortSchedulesForDisplay } from "@/lib/schedule-timing"
import { ensureOperationalDataForDateRange } from "@/lib/operational-reconciliation"
import { periodTotalsByClient, totalsFor, periodBasis } from '@/lib/dashboard-period'
import { monthKeyOf, monthPeriod, monthVisits, pauseMoneyForPeriods, toPeriodJobs, withPauseMoney } from '@/lib/month-figures'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  try {
    await requireAuth()
    logger.debug("[client-overview] Starting request...")

    const { searchParams } = new URL(request.url)
    const year = parseInt(searchParams.get("year") || businessNow().getFullYear().toString())
    const month = parseInt(searchParams.get("month") || businessNow().getMonth().toString())

    const now = businessNow()
    const period = monthPeriod(year, month, now)
    const { periodStart, periodEnd, isPastMonth } = period
    // Every month is counted from its visits, done and still to come, the
    // same visits the invoice bills: a projection from the schedules cannot
    // see skips, moved cleans, one-off jobs, a plan that changed partway
    // through, or a break (October came out $2,074 off Josh's sheet; in the
    // Nov 17 test round a December break showed on the invoice but not here,
    // and the month after it showed $0). The visits for the month are filled
    // in just below before anything is counted, so a later month has them too.

    await ensureOperationalDataForDateRange({
      startDate: periodStart,
      endDate: periodEnd,
      surface: 'dashboard',
    })

    logger.debug(`[client-overview] Fetching clients for ${year}-${month+1}...`)

    // Get all clients with their schedules, locations, and add-ons
    // A past month is history. An account that has since been deactivated still
    // did the work, so its figures must not disappear from the month it worked.
    // Any month: a client stopped partway through it did that month's work
    // until the stop, and the invoice bills it. Clients with no work in the
    // month and no service running are left out below.
    const clients = await prisma.client.findMany({
      include: {
        locations: {
          include: {
            schedules: {
              where: { isActive: true },
              include: {
                subcontractor: true,
                recurringAddOnServices: true,
              },
            },
          },
        },
      },
      orderBy: { name: 'asc' },
    })

    logger.debug(`[client-overview] Found ${clients.length} clients`)

    // The month's visits, the same ones the Clients list and the profile count
    // (lib/month-figures.ts), grouped by client-schedule below.
    const pastJobs = await monthVisits(period)

    type PastJob = typeof pastJobs[number]
    const jobsByClientSchedule = new Map<string, PastJob[]>()

    pastJobs.forEach(job => {
      const key = `${job.location.clientId}-${job.scheduleId || 'one-off'}`
      if (!jobsByClientSchedule.has(key)) {
        jobsByClientSchedule.set(key, [])
      }
      jobsByClientSchedule.get(key)!.push(job)
    })

    logger.debug(`[client-overview] Past month: found ${pastJobs.length} completed jobs`)

    // The month's figures, from the month's work. Grouped by the schedule each
    // job was actually on · taken from the job, so a schedule that has since
    // ended still counts the month it worked.
    // Breaks and pauses on flat-rate services, as the invoice counts them.
    const periodTotalsByClient_result = withPauseMoney(
      periodTotalsByClient(toPeriodJobs(pastJobs)),
      monthKeyOf(period),
      await pauseMoneyForPeriods([period]),
    )

    // Calculate AVG and Period data for each client
    const clientData = clients.map(client => {
      // Flatten all schedules for this client
      const schedules = client.locations.flatMap(loc => loc.schedules)

      // A client with no active recurring schedule was dropped here, before
      // their one-off work was ever looked at · so one-off-only accounts, and
      // accounts whose schedule has since ended, vanished from past months.
      const periodWork = totalsFor(periodTotalsByClient_result, client.id)
      if ((schedules.length === 0 || !client.isActive) && !(periodWork.jobCount > 0)) {
        return null // Skip clients with no active schedules and no work that month
      }

      const sortedSchedules = sortSchedulesForDisplay(schedules)
      const primarySchedule = getPrimaryScheduleForDisplay(sortedSchedules) || schedules[0] || null
      const displaySchedules = sortedSchedules.filter(schedule => getScheduleLifecycle(schedule) !== 'ended')
      const displayFrequencySchedules = displaySchedules.length > 0 ? displaySchedules : sortedSchedules

      const currentAverageSchedules = schedules.filter(
        schedule => getScheduleLifecycle(schedule) === 'current'
      )
      const avgSchedules = currentAverageSchedules.length > 0
        ? currentAverageSchedules
        : primarySchedule
          ? [primarySchedule]
          : []

      // Calculate AVG values (based on the schedule(s) in effect now)
      let avgRevenue = 0
      let avgCleanerCost = 0
      let avgAddonRevenue = 0
      let avgAddonCleanerCost = 0

      // Period values
      let periodRevenue = 0
      let periodCleanerCost = 0
      let periodJobCount = 0

      const subcontractorName = primarySchedule?.subcontractor?.name || 'Unassigned'

      // Collect add-ons for display
      const addOns: string[] = []

      avgSchedules.forEach(schedule => {
        const projectableSchedule = schedule as unknown as ProjectableSchedule
        const avgOccurrences = getAverageScheduleOccurrencesPerMonth({
          frequency: projectableSchedule.frequency,
          startDate: projectableSchedule.startDate,
          cadenceAnchor: projectableSchedule.cadenceAnchor,
          endDate: projectableSchedule.endDate ?? null,
          daysOfWeek: projectableSchedule.daysOfWeek,
          monthlyPattern: projectableSchedule.monthlyPattern,
          customDates: projectableSchedule.customDates,
          excludedDates: projectableSchedule.excludedDates,
        })
        // Fall back to the client-level pay type when the schedule-level field is missing.
        // Without this, legacy schedules that pre-date the schedule-level pay-type column
        // default to PER_CLEAN, which multiplies a stored monthly amount by the average
        // occurrences-per-month — wildly overstating either revenue or cost and making
        // Net Profit look hugely negative on the dashboard.
        const clientPayType = schedule.clientPayType || client.billingType || 'PER_CLEAN'
        const subPayType = schedule.subcontractorPayType || client.cleanerPayType || 'PER_CLEAN'

        // ── AVG Base Revenue ──
        if (clientPayType === 'FLAT_RATE') {
          avgRevenue += schedule.defaultClientRate
        } else {
          avgRevenue += schedule.defaultClientRate * avgOccurrences
        }

        // ── AVG Base Cleaner Cost ──
        if (subPayType === 'FLAT_RATE') {
          avgCleanerCost += schedule.defaultSubcontractorRate
        } else {
          avgCleanerCost += schedule.defaultSubcontractorRate * avgOccurrences
        }

        // ── AVG Add-ons ──
        schedule.recurringAddOnServices?.forEach(addon => {
          const addonFreq = addon.frequency || 'MONTHLY'
          const addonAvgOccurrences = getAvgOccurrencesPerMonth(addonFreq, undefined)

          avgAddonRevenue += addon.clientRate * addonAvgOccurrences
          avgAddonCleanerCost += addon.subcontractorRate * addonAvgOccurrences

          const freqDisplay = addonFreq === 'MONTHLY' ? 'monthly' :
                             addonFreq === 'EVERY_6_WEEKS' ? 'every 6 weeks' : addonFreq.toLowerCase()
          addOns.push(`${addon.description}: $${addon.clientRate} ${freqDisplay}${addon.subcontractorRate > 0 ? `, Cleaner $${addon.subcontractorRate}` : ''}`)
        })
      })

      // The month, from its visits: every schedule they are on, ended or not,
      // plus one-off work, at the rates on record.
      const actual = totalsFor(periodTotalsByClient_result, client.id)
      periodRevenue = actual.revenue
      periodCleanerCost = actual.cleanerCost
      periodJobCount = actual.jobCount

      // One-off work is included in the figures above, by the same pass.

      // Combine frequencies for display
      const frequencies = displayFrequencySchedules.map(s => formatFrequency(s.frequency, s.daysOfWeek || undefined, s.monthlyPattern || undefined))
      const uniqueFreqs = [...new Set(frequencies)]

      return {
        id: client.id,
        name: client.name,
        propertyType: client.propertyType ?? null,
        cleanerAssigned: subcontractorName,
        frequency: uniqueFreqs.join('; '),
        // A one-off-only account has no schedule to read these from, and the
        // client's own billing type is the right answer for it.
        clientPayType: formatPayType(primarySchedule?.clientPayType || client.billingType || 'PER_CLEAN'),
        cleanerPayType: formatPayType(primarySchedule?.subcontractorPayType || client.cleanerPayType || 'PER_CLEAN'),
        addOns: addOns.length > 0 ? addOns.join('; ') : '-',

        // AVG calculations
        avgRevenue: avgRevenue + avgAddonRevenue,
        avgCleanerCost: avgCleanerCost + avgAddonCleanerCost,
        avgProfit: (avgRevenue + avgAddonRevenue) - (avgCleanerCost + avgAddonCleanerCost),

        // Period calculations
        periodJobCount,
        periodRevenue,
        periodCleanerCost,
        periodProfit: periodRevenue - periodCleanerCost,

        // Breakdown for drill-down
        breakdown: {
          avgBaseRevenue: avgRevenue,
          avgBaseCleanerCost: avgCleanerCost,
          avgAddonRevenue,
          avgAddonCleanerCost,
          scheduleCount: schedules.length,
          oneOffCount: (jobsByClientSchedule.get(`${client.id}-one-off`) || []).length,
        }
      }
    }).filter(Boolean)

    // Calculate totals
    const totals = {
      avgRevenue: clientData.reduce((sum, c) => sum + (c?.avgRevenue || 0), 0),
      avgCleanerCost: clientData.reduce((sum, c) => sum + (c?.avgCleanerCost || 0), 0),
      avgProfit: clientData.reduce((sum, c) => sum + (c?.avgProfit || 0), 0),
      periodRevenue: clientData.reduce((sum, c) => sum + (c?.periodRevenue || 0), 0),
      periodCleanerCost: clientData.reduce((sum, c) => sum + (c?.periodCleanerCost || 0), 0),
      periodProfit: clientData.reduce((sum, c) => sum + (c?.periodProfit || 0), 0),
      periodJobCount: clientData.reduce((sum, c) => sum + (c?.periodJobCount || 0), 0),
    }

    return NextResponse.json(
      {
        clients: clientData,
        totals,
        period: {
          year,
          month,
          label: format(periodStart, 'MMMM yyyy'),
          isFuture: !isPastMonth && periodStart > now,
          // Recorded work, or a projection from the schedule calendar. The
          // screen called every month "actuals" and showed Net Profit under it.
          basis: periodBasis(isPastMonth),
        },
      },
      {
        headers: {
          // Not cached: reused for up to a minute, an edit made elsewhere (a break, a payment) showed on the invoice but not here (audit, Dec 5).
          'Cache-Control': 'private, no-store',
        },
      }
    )
  } catch (error) {
    logger.error("[client-overview] Error:", {
      message: error instanceof Error ? error.message : 'Unknown error',
      stack: error instanceof Error ? error.stack : undefined,
      name: error instanceof Error ? error.name : undefined,
    })
    return handleApiError(error, "Failed to fetch client overview data")
  }
}
