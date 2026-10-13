import { NextResponse } from 'next/server'
import { invalidateReconciliationCache } from '@/lib/operational-reconciliation'
import { z } from 'zod'
import { addDays, subDays, startOfDay } from 'date-fns'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { businessNow } from '@/lib/business-time'
import { carryVisitsForward } from '@/lib/carry-visits'
import { logger } from '@/lib/logger'
import { revalidateSchedulePages } from '@/lib/revalidate'
import { triggerSystemRefresh } from '@/lib/cascading-updates'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { parseDateOnly, parseDateOnlyForStorage } from '@/lib/date-only'

const pauseSchema = z.object({
  pauseFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pause start must be YYYY-MM-DD'),
  pauseTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  indefinite: z.boolean().optional().default(false),
  carryForwardRecurringAddOns: z.boolean().optional().default(true),
  breakName: z.string().trim().max(120, 'Break name must be 120 characters or fewer.').optional(),
  billing: z.enum(['reduce', 'full']).optional().default('reduce'),
  creditMode: z.enum(['visits', 'days', 'custom']).optional(),
  creditAmount: z.number().finite().min(0, 'Custom credit cannot be negative.').optional(),
}).superRefine((value, context) => {
  if (value.billing === 'reduce' && value.creditMode === 'custom' && !value.creditAmount) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['creditAmount'],
      message: 'Enter a custom credit amount greater than zero.',
    })
  }
})

/**
 * Pause a schedule over a date range. Models the pause as the interval model
 * already does: the current schedule ends the day before the pause; for a finite
 * pause a copy resumes the day after. Job regeneration then clears the paused
 * cleans (protected/invoiced ones stay) and rebuilds the resumed ones.
 */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  // A schedule change must show its new cleans immediately.
  invalidateReconciliationCache()
  try {
    await requireAuth()
    const parsed = pauseSchema.safeParse(await request.json())
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0].message }, { status: 400 })
    }
    const {
      pauseFrom,
      pauseTo,
      indefinite,
      carryForwardRecurringAddOns,
      breakName,
      billing,
      creditMode,
      creditAmount,
    } = parsed.data

    const schedule = await prisma.schedule.findUnique({
      where: { id: params.id },
      include: {
        location: { include: { client: true } },
        recurringAddOnServices: { where: { isRecurring: true } },
      },
    })
    if (!schedule) return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
    if (schedule.pauseFrom) {
      return NextResponse.json({ error: 'This schedule interval has already been paused.' }, { status: 409 })
    }

    const today = startOfDay(businessNow())
    const pauseFromLocal = startOfDay(parseDateOnly(pauseFrom)!)
    if (pauseFromLocal < today) {
      return NextResponse.json({ error: 'Pause start must be today or later.' }, { status: 400 })
    }
    if (!indefinite && !pauseTo) {
      return NextResponse.json({ error: 'Provide a pause end date, or mark the pause indefinite.' }, { status: 400 })
    }
    if (pauseTo && startOfDay(parseDateOnly(pauseTo)!) < pauseFromLocal) {
      return NextResponse.json({ error: 'Pause end cannot be before pause start.' }, { status: 400 })
    }

    // Stored as UTC-noon (what job regeneration reads back consistently).
    const pauseFromStorage = parseDateOnlyForStorage(pauseFrom)!
    const scheduleStart = parseDateOnlyForStorage(schedule.startDate)!
    if (pauseFromStorage < scheduleStart) {
      return NextResponse.json({ error: 'Pause start cannot be before the schedule starts.' }, { status: 400 })
    }
    const newOldEnd = subDays(pauseFromStorage, 1)
    const existingEnd = schedule.endDate ? parseDateOnlyForStorage(schedule.endDate) : null
    if (existingEnd && pauseFromStorage > existingEnd) {
      return NextResponse.json({ error: 'Pause start cannot be after the schedule ends.' }, { status: 400 })
    }
    // Never extend a schedule that already ends before the pause.
    const oldEndDate = existingEnd && existingEnd < newOldEnd ? existingEnd : newOldEnd
    const pauseToStorage = !indefinite && pauseTo ? parseDateOnlyForStorage(pauseTo) : null
    const pauseBilling = billing.toUpperCase()
    const pauseCreditMode = billing === 'reduce' ? (creditMode ?? 'visits').toUpperCase() : null
    const pauseCreditAmount = billing === 'reduce' && creditMode === 'custom'
      ? creditAmount
      : null

    let resumeScheduleId: string | null = null

    await prisma.$transaction(async (tx) => {
      await tx.schedule.update({
        where: { id: schedule.id },
        data: {
          endDate: oldEndDate,
          pauseFrom: pauseFromStorage,
          pauseTo: pauseToStorage,
          pauseName: breakName || null,
          pauseBilling,
          pauseCreditMode,
          pauseCreditAmount,
        },
      })

      if (pauseToStorage) {
        const resumeStart = addDays(pauseToStorage, 1)
        const resume = await tx.schedule.create({
          data: {
            locationId: schedule.locationId,
            frequency: schedule.frequency,
            daysOfWeek: schedule.daysOfWeek,
            monthlyPattern: schedule.monthlyPattern,
            customDates: schedule.customDates,
            startDate: resumeStart,
            // Week parity counts from the original series, or an every-two-
            // weeks client comes back from a break on the wrong weeks.
            cadenceAnchor: schedule.cadenceAnchor ?? schedule.startDate,
            endDate: existingEnd ?? null, // resume keeps the schedule's original end, if any
            defaultClientRate: schedule.defaultClientRate,
            defaultSubcontractorRate: schedule.defaultSubcontractorRate,
            clientPayType: schedule.clientPayType,
            subcontractorPayType: schedule.subcontractorPayType,
            subcontractorId: schedule.subcontractorId,
            timeType: schedule.timeType,
            startTime: schedule.startTime,
            startWindowBegin: schedule.startWindowBegin,
            startWindowEnd: schedule.startWindowEnd,
            isActive: true,
            excludedDates: schedule.excludedDates,
          },
        })
        resumeScheduleId = resume.id

        // Visits after the break with one-off changes or skips carry on in
        // the resumed interval (audit CF-04). Those during the break go with
        // the break. See lib/carry-visits.ts.
        await carryVisitsForward(tx, schedule.id, resume.id, resumeStart)

        if (carryForwardRecurringAddOns && schedule.recurringAddOnServices.length > 0) {
          await tx.addOnService.createMany({
            data: schedule.recurringAddOnServices.map((a) => ({
              scheduleId: resume.id,
              description: a.description,
              clientRate: a.clientRate,
              subcontractorRate: a.subcontractorRate,
              frequency: a.frequency,
              isRecurring: true,
            })),
          })
        }
      }
    })

    await regenerateJobsForSchedule(schedule.id, { rebuildDraftInvoicedJobs: true })
    if (resumeScheduleId) await regenerateJobsForSchedule(resumeScheduleId, { rebuildDraftInvoicedJobs: true })

    revalidateSchedulePages(schedule.location.client.id)
    await triggerSystemRefresh()

    return NextResponse.json({
      success: true,
      pausedScheduleId: schedule.id,
      resumeScheduleId,
      indefinite: !!indefinite,
      pausePolicy: {
        name: breakName || null,
        billing: pauseBilling,
        creditMode: pauseCreditMode,
        creditAmount: pauseCreditAmount,
      },
    })
  } catch (error) {
    logger.error('Error pausing schedule:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to pause schedule' },
      { status: 500 },
    )
  }
}
