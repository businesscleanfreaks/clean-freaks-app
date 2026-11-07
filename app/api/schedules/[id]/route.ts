import { NextResponse } from 'next/server'
import { invalidateReconciliationCache } from '@/lib/operational-reconciliation'
import { prisma } from '@/lib/db'
import { revalidateSchedulePages } from '@/lib/revalidate'
import { updateScheduleSchema } from '@/lib/validations'
import { logger } from '@/lib/logger'
import { triggerSystemRefresh } from '@/lib/cascading-updates'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { clearVisitsAfterEnd, clearVisitsBeforeStart } from '@/lib/schedule-end'
import { parseDateOnlyForStorage } from '@/lib/date-only'
import { businessToday, businessTodayKey } from '@/lib/business-time'
import { anchorAfterEdit } from '@/lib/first-clean'
import { requireAuth } from '@/lib/auth'
import { handleApiError } from '@/lib/api-error-handler'

export async function DELETE(
  request: Request,
  { params }: { params: { id: string } }
) {
  // A schedule change must show its new cleans immediately.
  invalidateReconciliationCache()
  try {
    await requireAuth()

    // Get schedule with client info before deleting
    const schedule = await prisma.schedule.findUnique({
      where: { id: params.id },
      include: {
        location: {
          include: {
            client: true,
          },
        },
      },
    })

    if (!schedule) {
      return NextResponse.json(
        { error: 'Schedule not found' },
        { status: 404 }
      )
    }

    // Check if schedule has any invoiced or paid jobs before deletion
    // Jobs that aren't invoiced or paid will be automatically deleted (cascade)
    const invoicedJobCount = await prisma.job.count({
      where: {
        scheduleId: params.id,
        invoiced: true,
      },
    })

    const paidJobCount = await prisma.job.count({
      where: {
        scheduleId: params.id,
        subcontractorPaid: true,
      },
    })

    if (invoicedJobCount > 0) {
      return NextResponse.json(
        { 
          error: `Cannot delete schedule. This schedule has ${invoicedJobCount} invoiced job(s). Please delete the associated invoices first.` 
        },
        { status: 400 }
      )
    }

    if (paidJobCount > 0) {
      return NextResponse.json(
        { 
          error: `Cannot delete schedule. This schedule has ${paidJobCount} job(s) that have been paid to subcontractors. Please handle those payments first.` 
        },
        { status: 400 }
      )
    }

    await prisma.schedule.delete({
      where: { id: params.id },
    })

    // Revalidate all schedule-related pages
    revalidateSchedulePages(schedule.location.client.id)

    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error('Error deleting schedule:', error)
    return handleApiError(error, 'Failed to delete schedule')
  }
}


export async function PUT(
  request: Request,
  { params }: { params: { id: string } }
) {
  // A schedule change must show its new cleans immediately.
  invalidateReconciliationCache()
  try {
    await requireAuth()

    const body = await request.json()
    
    // Validate request body
    const validationResult = updateScheduleSchema.safeParse(body)
    if (!validationResult.success) {
      return NextResponse.json(
        { error: validationResult.error.errors[0].message },
        { status: 400 }
      )
    }
    
    // Convert date strings to Date objects for Prisma if they're strings
    // Also exclude locationId from update data (it's a relation field and can't be updated)
    // Fix any field name mismatches (e.g., subcontractor -> subcontractorId)
    const { locationId, subcontractor, ...updateData } = validationResult.data as Record<string, unknown>
    if (subcontractor && !updateData.subcontractorId) {
      updateData.subcontractorId = subcontractor
    }
    if (updateData.startDate) {
      updateData.startDate = parseDateOnlyForStorage(updateData.startDate as string | Date)
    }
    if (updateData.endDate) {
      updateData.endDate = parseDateOnlyForStorage(updateData.endDate as string | Date)
    }
    if (updateData.cadenceAnchor) {
      updateData.cadenceAnchor = parseDateOnlyForStorage(updateData.cadenceAnchor as string)
    }
    
    // Ensure only valid Prisma fields are included (remove any undefined or null values that might cause issues)
    const cleanUpdateData: Record<string, unknown> = {}
    Object.keys(updateData).forEach(key => {
      if (updateData[key] !== undefined) {
        cleanUpdateData[key] = updateData[key]
      }
    })

    const existingSchedule = await prisma.schedule.findUnique({
      where: { id: params.id },
      include: {
        location: {
          include: {
            client: true,
          },
        },
      },
    })

    if (!existingSchedule) {
      return NextResponse.json(
        { error: 'Schedule not found' },
        { status: 404 }
      )
    }

    const hasUpdatedStartDate = Object.prototype.hasOwnProperty.call(cleanUpdateData, 'startDate')
    const hasUpdatedEndDate = Object.prototype.hasOwnProperty.call(cleanUpdateData, 'endDate')

    // A schedule that has not started yet, given a new start date, is on the
    // weeks of its new first clean. Its weeks used to stay counted from the
    // old start, so an every-two-weeks client moved to the following week
    // still cleaned on the old weeks. Once it has started, its weeks only
    // change when they are picked on purpose (cadenceAnchor).
    if (hasUpdatedStartDate && !('cadenceAnchor' in cleanUpdateData)) {
      const anchor = anchorAfterEdit(existingSchedule, cleanUpdateData as { startDate?: Date }, businessTodayKey())
      if (anchor !== existingSchedule.cadenceAnchor) cleanUpdateData.cadenceAnchor = anchor
    }
    const nextStartDate = hasUpdatedStartDate
      ? (cleanUpdateData.startDate as Date)
      : existingSchedule.startDate
    const nextEndDate = hasUpdatedEndDate
      ? (cleanUpdateData.endDate as Date | null)
      : existingSchedule.endDate

    if (nextEndDate && nextEndDate < nextStartDate) {
      return NextResponse.json(
        { error: 'The schedule end date cannot be before its start date.' },
        { status: 400 }
      )
    }

    const clientUpdateData: { billingType?: string; cleanerPayType?: string } = {}
    if (typeof cleanUpdateData.clientPayType === 'string') {
      clientUpdateData.billingType = cleanUpdateData.clientPayType
    }
    if (typeof cleanUpdateData.subcontractorPayType === 'string') {
      clientUpdateData.cleanerPayType = cleanUpdateData.subcontractorPayType
    }

    const schedule = await prisma.$transaction(async (tx) => {
      if (Object.keys(clientUpdateData).length > 0) {
        await tx.client.update({
          where: { id: existingSchedule.location.client.id },
          data: clientUpdateData,
        })
      }

      return tx.schedule.update({
        where: { id: params.id },
        data: cleanUpdateData,
        include: {
          location: {
            include: {
              client: true,
            },
          },
        },
      })
    })

    // Regenerate from TODAY forward. An explicit edit still rebuilds cleans a
    // DRAFT invoice was auto-generated for, but only ahead of today.
    //
    // This used to pass `schedule.startDate`, which made the rebuild reach back
    // to the day the account opened: every unbilled clean since then was
    // deleted and recreated from the pattern, losing rescheduled dates, job
    // notes, per-job rate and cleaner overrides, one-off add-ons and the draft
    // invoices covering them. Saving the form at all was destructive.
    const summary = await regenerateJobsForSchedule(schedule.id, {
      rebuildDraftInvoicedJobs: true,
    })

    // The rebuild only reaches today forward, so an end date in the past also
    // clears the visits between it and today (lib/schedule-end.ts). Paid,
    // invoiced or hand-moved ones stay and are reported back.
    const afterEnd = hasUpdatedEndDate && schedule.endDate
      ? await clearVisitsAfterEnd(prisma, schedule.id, schedule.endDate)
      : null
    // A start moved later clears the visits from today up to it (lib/schedule-end.ts).
    const beforeStart = hasUpdatedStartDate && schedule.startDate > existingSchedule.startDate
      ? await clearVisitsBeforeStart(prisma, schedule.id, businessToday(), schedule.startDate)
      : null

    // Revalidate all schedule-related pages
    revalidateSchedulePages(schedule.location.client.id)

    // Trigger system refresh since job regeneration affects many entities
    await triggerSystemRefresh()

    return NextResponse.json({ ...schedule, regenerationSummary: summary, afterEnd, beforeStart })
  } catch (error) {
    logger.error('Error updating schedule:', error)
    return handleApiError(error, 'Failed to update schedule')
  }
}
