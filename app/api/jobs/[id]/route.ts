import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { revalidateJobPages, revalidateInvoicePages } from '@/lib/revalidate'
import { updateJobSchema } from '@/lib/validations'
import { handleApiError, createErrorResponse } from '@/lib/api-error-handler'
import { logger } from '@/lib/logger'
import { cascadeJobUpdate } from '@/lib/cascading-updates'
import { hasFinalInvoice } from '@/lib/invoice-status'
import { draftLineUpdates } from '@/lib/draft-invoice-lines'
import { jobChangeBlockedReason } from '@/lib/job-mutation-guard'
import { removeJobsFromDraftInvoices, restoredJobFields } from '@/lib/job-cancellation'
import { requireAuth } from '@/lib/auth'
import { overridesAfterEdit, type VisitFacts } from '@/lib/visit-overrides'
import { parseDateOnlyForStorage } from '@/lib/date-only'

async function recalculateDraftInvoiceTotal(invoiceId: string, tx: any) {
  const lineItems = await tx.invoiceLineItem.findMany({
    where: { invoiceId },
    select: { amount: true },
  })
  const totalAmount = lineItems.reduce((sum: number, item: { amount: number }) => sum + item.amount, 0)
  await tx.invoice.update({
    where: { id: invoiceId },
    data: { totalAmount },
  })
}

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try {
    await requireAuth()

    const resolvedParams = await Promise.resolve(params)
    const body = await request.json()
    
    // Validate request body
    const validationResult = updateJobSchema.safeParse(body)
    if (!validationResult.success) {
      return createErrorResponse(
        validationResult.error.errors[0].message,
        400,
        'VALIDATION_ERROR'
      )
    }
    
    const {
      locationId,
      subcontractorId,
      vendorId,
      date,
      startTime,
      startWindowBegin,
      startWindowEnd,
      clientRate,
      subcontractorRate,
      status,
      subcontractorPaid,
      vendorPaid,
      cancellationFee,
      usualCleanerCut,
      clientCredit,
      notes,
      isTrial,
      trialNotes,
    } = validationResult.data

    // All job updates now happen in a transaction to prevent race conditions
    // The job state is checked INSIDE the transaction to ensure consistency
    const result = await prisma.$transaction(async (tx) => {
      // Get current job state INSIDE the transaction (prevents race conditions)
      const currentJob = await tx.job.findUnique({
        where: { id: resolvedParams.id },
        select: {
          invoiced: true,
          subcontractorPaid: true,
          vendorPaid: true,
          status: true,
          scheduleId: true,
          vendorId: true,
          subcontractorId: true,
          date: true,
          startTime: true,
          startWindowBegin: true,
          startWindowEnd: true,
          clientRate: true,
          subcontractorRate: true,
          cancellationFee: true,
          clientCredit: true,
          usualCleanerCut: true,
          overrides: true,
          schedule: {
            select: {
              defaultClientRate: true,
              defaultSubcontractorRate: true,
              clientPayType: true,
              subcontractorPayType: true,
              subcontractorId: true,
              timeType: true,
              startTime: true,
              startWindowBegin: true,
              startWindowEnd: true,
            },
          },
          location: {
            include: {
              client: true,
            },
          },
          invoiceLineItems: {
            include: {
              invoice: {
                select: { id: true, status: true },
              },
            },
          },
        },
      })

      if (!currentJob) {
        return { error: 'Job not found' as const, status: 404 as const }
      }

      // These rules now live in lib/job-mutation-guard.ts, so the bulk route
      // asks exactly the same question. It used to ask none of it: a change
      // refused here was accepted through a batch, which is how work moved
      // away from a cleaner who had already been paid for it.
      const blockedReason = jobChangeBlockedReason(
        {
          id: resolvedParams.id,
          status: currentJob.status,
          scheduleId: currentJob.scheduleId,
          subcontractorPaid: currentJob.subcontractorPaid,
          vendorPaid: currentJob.vendorPaid,
          invoiceLineItems: currentJob.invoiceLineItems,
        },
        {
          reschedulesOrReprices:
            date !== undefined ||
            clientRate !== undefined ||
            subcontractorRate !== undefined ||
            locationId !== undefined,
          changesWorker: vendorId !== undefined || subcontractorId !== undefined,
          assignsVendor: Boolean(vendorId),
          status,
          // Compared as the route writes it below, so a form that re-sends the
          // fee it already has is not read as changing it.
          changesCancellationFee:
            cancellationFee !== undefined &&
            (cancellationFee && cancellationFee > 0 ? cancellationFee : null) !== (currentJob.cancellationFee ?? null),
        },
      )
      if (blockedReason) {
        return { error: blockedReason, status: 400 as const }
      }

      // The skip credit and the cut off the usual cleaner's month (week 3
      // item 3) change what a flat month bills and pays, so they lock like a
      // price (item 11): not once the month's invoice is sent, nor once the
      // cleaner's month is paid. Neither shows on the visit's own lines.
      const newCredit = clientCredit === undefined ? undefined : (clientCredit && clientCredit > 0 ? clientCredit : null)
      if (newCredit !== undefined && newCredit !== (currentJob.clientCredit ?? null)) {
        const sent = await tx.invoice.findFirst({
          where: {
            clientId: currentJob.location.clientId,
            status: { notIn: ['DRAFT', 'VOID'] },
            billingPeriodStart: { lte: currentJob.date },
            billingPeriodEnd: { gte: currentJob.date },
          },
          select: { id: true },
        })
        if (sent) {
          return { error: "This clean's month is on a sent or paid invoice, so its credit can't change. Take it off the invoice first.", status: 400 as const }
        }
      }
      if (usualCleanerCut !== undefined && (usualCleanerCut ?? null) !== (currentJob.usualCleanerCut ?? null) && currentJob.scheduleId) {
        const d = currentJob.date
        const paid = await tx.job.findFirst({
          where: {
            scheduleId: currentJob.scheduleId,
            subcontractorPaid: true,
            date: { gte: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)), lt: new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)) },
          },
          select: { id: true },
        })
        if (paid) {
          return { error: "The cleaner's month is already paid, so what comes off it can't change. Please void the payment first.", status: 400 as const }
        }
      }

      // Handle excluded dates and conflict detection for recurring jobs being rescheduled
      if (date !== undefined && currentJob.scheduleId) {
        // Noon UTC, how every visit day is stored. `date + 'T12:00:00'` was
        // noon in the SERVER's zone, a different instant anywhere but UTC.
        const newDate = parseDateOnlyForStorage(date)!
        const originalDate = new Date(currentJob.date)
        const originalDateStr = originalDate.toISOString().split('T')[0]

        // Check for conflict on new date (inside transaction)
        // Use noon UTC (same as how jobs are stored) to match correctly
        const conflict = await tx.job.findFirst({
          where: {
            scheduleId: currentJob.scheduleId,
            date: newDate,
            id: { not: resolvedParams.id },
          },
        })

        if (conflict) {
          return {
            error: 'A job already exists for this date. Please choose a different date.' as const,
            status: 400 as const,
          }
        }

        // Add original date to excluded dates if it's not already there
        const schedule = await tx.schedule.findUnique({
          where: { id: currentJob.scheduleId },
        })

        if (schedule) {
          const excludedDates: string[] = schedule.excludedDates 
            ? JSON.parse(schedule.excludedDates) 
            : []

          if (!excludedDates.includes(originalDateStr)) {
            excludedDates.push(originalDateStr)
            await tx.schedule.update({
              where: { id: currentJob.scheduleId },
              data: { excludedDates: JSON.stringify(excludedDates) },
            })
          }
        }
      }

      const updateData: {
        locationId?: string
        subcontractorId?: string | null
        vendorId?: string | null
        date?: Date
        startTime?: string | null
        startWindowBegin?: string | null
        startWindowEnd?: string | null
        clientRate?: number
        subcontractorRate?: number
        status?: string
        subcontractorPaid?: boolean
        vendorPaid?: boolean
        cancellationFee?: number | null
        usualCleanerCut?: number | null
        clientCredit?: number | null
        notes?: string | null
        isTrial?: boolean
        trialNotes?: string | null
        overrides?: string[]
      } = {}

      if (locationId !== undefined) updateData.locationId = locationId
      if (subcontractorId !== undefined) {
        updateData.subcontractorId = subcontractorId || null
        if (subcontractorId) {
          updateData.vendorId = null
          updateData.vendorPaid = false
        } else if (vendorId === undefined && currentJob.vendorId) {
          updateData.vendorId = null
          updateData.vendorPaid = false
        }
      }
      if (vendorId !== undefined) {
        updateData.vendorId = vendorId || null
        if (vendorId) {
          updateData.subcontractorId = null
          updateData.subcontractorPaid = false
        } else {
          updateData.vendorPaid = false
        }
      }
      if (date !== undefined) updateData.date = parseDateOnlyForStorage(date)!
      if (startTime !== undefined) updateData.startTime = startTime || null
      if (startWindowBegin !== undefined) updateData.startWindowBegin = startWindowBegin || null
      if (startWindowEnd !== undefined) updateData.startWindowEnd = startWindowEnd || null
      if (clientRate !== undefined) updateData.clientRate = clientRate
      if (subcontractorRate !== undefined) updateData.subcontractorRate = subcontractorRate
      if (status !== undefined) updateData.status = status
      if (subcontractorPaid !== undefined) {
        updateData.subcontractorPaid = subcontractorPaid
      }
      if (vendorPaid !== undefined) {
        updateData.vendorPaid = vendorPaid
      }
      if (cancellationFee !== undefined) {
        updateData.cancellationFee = cancellationFee && cancellationFee > 0 ? cancellationFee : null
      }
      if (usualCleanerCut !== undefined) updateData.usualCleanerCut = usualCleanerCut
      if (clientCredit !== undefined) updateData.clientCredit = clientCredit && clientCredit > 0 ? clientCredit : null
      // Back to the usual cleaner on a flat-paid service: the clean is part of
      // their month again, at the month's rate, not the substitute's.
      if (
        subcontractorId && subcontractorRate === undefined &&
        subcontractorId !== currentJob.subcontractorId &&
        subcontractorId === currentJob.schedule?.subcontractorId &&
        currentJob.schedule.subcontractorPayType === 'FLAT_RATE'
      ) {
        updateData.subcontractorRate = currentJob.schedule.defaultSubcontractorRate
        updateData.usualCleanerCut = null
      }
      if (notes !== undefined) updateData.notes = notes || null
      if (isTrial !== undefined) updateData.isTrial = isTrial
      if (trialNotes !== undefined) updateData.trialNotes = trialNotes || null

      // Handle cancelled job cleanup
      const isBeingCancelled = status === 'CANCELLED' && currentJob.status !== 'CANCELLED'
      // COMPLETED counts as a restore too: the invoice workspace corrects a
      // cancelled clean straight to completed when the reviewer knows it did
      // happen, and that clean must recover its rate and shed its late-cancel
      // fee exactly as one restored to SCHEDULED does.
      const isBeingRestored =
        (status === 'SCHEDULED' || status === 'COMPLETED') && currentJob.status === 'CANCELLED'

      // Recovers the schedule's rates and drops the late-cancel fee, the same
      // way the bulk route restores (lib/job-cancellation.ts).
      if (isBeingRestored) {
        Object.assign(updateData, restoredJobFields(currentJob, { clientRate, subcontractorRate, cancellationFee }))
      }

      // Remember which schedule facts this one visit now holds on its own
      // (moved, a substitute, its own time or price), so a later schedule
      // edit keeps them instead of rebuilding the visit (audit CF-03).
      if (currentJob.schedule) {
        const before: VisitFacts = {
          date: currentJob.date,
          startTime: currentJob.startTime,
          startWindowBegin: currentJob.startWindowBegin,
          startWindowEnd: currentJob.startWindowEnd,
          subcontractorId: currentJob.subcontractorId,
          vendorId: currentJob.vendorId,
          clientRate: currentJob.clientRate,
          subcontractorRate: currentJob.subcontractorRate,
        }
        const after: VisitFacts = {
          date: updateData.date ?? before.date,
          startTime: updateData.startTime !== undefined ? updateData.startTime : before.startTime,
          startWindowBegin: updateData.startWindowBegin !== undefined ? updateData.startWindowBegin : before.startWindowBegin,
          startWindowEnd: updateData.startWindowEnd !== undefined ? updateData.startWindowEnd : before.startWindowEnd,
          subcontractorId: updateData.subcontractorId !== undefined ? updateData.subcontractorId : before.subcontractorId,
          vendorId: updateData.vendorId !== undefined ? updateData.vendorId : before.vendorId,
          clientRate: updateData.clientRate ?? before.clientRate,
          subcontractorRate: updateData.subcontractorRate ?? before.subcontractorRate,
        }
        const overrides = overridesAfterEdit(currentJob.overrides, before, after, currentJob.schedule)
        if (overrides.join() !== currentJob.overrides.join()) updateData.overrides = overrides
      }

      // Handle payment cleanup if unmarking as unpaid
      if (subcontractorPaid === false) {
        const paymentLineItems = await tx.subcontractorPaymentLineItem.findMany({
          where: { jobId: resolvedParams.id },
          include: {
            payment: {
              include: {
                lineItems: true,
              },
            },
          },
        })
        
        for (const lineItem of paymentLineItems) {
          if (lineItem.payment.lineItems.length === 1) {
            await tx.subcontractorPayment.delete({
              where: { id: lineItem.payment.id },
            })
          } else {
            await tx.subcontractorPaymentLineItem.delete({
              where: { id: lineItem.id },
            })
            await tx.subcontractorPayment.update({
              where: { id: lineItem.payment.id },
              data: {
                totalAmount: Math.max(0, lineItem.payment.totalAmount - lineItem.amount),
              },
            })
          }
        }
      }

      if (vendorPaid === false) {
        const paymentLineItems = await tx.vendorPaymentLineItem.findMany({
          where: { jobId: resolvedParams.id },
          include: {
            payment: {
              include: {
                lineItems: true,
              },
            },
          },
        })

        for (const lineItem of paymentLineItems) {
          if (lineItem.payment.lineItems.length === 1) {
            await tx.vendorPayment.delete({
              where: { id: lineItem.payment.id },
            })
          } else {
            await tx.vendorPaymentLineItem.delete({
              where: { id: lineItem.id },
            })
            await tx.vendorPayment.update({
              where: { id: lineItem.payment.id },
              data: {
                totalAmount: Math.max(0, lineItem.payment.totalAmount - lineItem.amount),
              },
            })
          }
        }
      }

      // Handle cancelled job cleanup · the same code the bulk route runs, which
      // is the point: cancelling in a batch used to skip all of this.
      if (isBeingCancelled) {
        await removeJobsFromDraftInvoices(tx, [resolvedParams.id])
      }
      
      // Update the job
      const updatedJob = await tx.job.update({
        where: { id: resolvedParams.id },
        data: updateData,
        include: {
          location: {
            include: {
              client: true,
            },
          },
          subcontractor: true,
          vendor: true,
        },
      })

      // Only the facts a draft line actually bills on. This used to fire on
      // startTime and either end of the arrival window too, and then rewrote
      // EVERY draft line for this job to the job's client rate · so moving a
      // clean from 9am to 10am repriced its add-on line and changed the
      // invoice total. The rule lives in lib/draft-invoice-lines.ts.
      const rateChanged =
        clientRate !== undefined && clientRate !== currentJob.clientRate
      // Compared exactly as the route WRITES it (parseDateOnlyForStorage above),
      // so a re-submitted identical day does not read as a change.
      const dateChanged =
        date !== undefined &&
        parseDateOnlyForStorage(date)!.getTime() !== currentJob.date.getTime()

      if (rateChanged || dateChanged) {
        const draftLineItems = await tx.invoiceLineItem.findMany({
          where: {
            jobId: resolvedParams.id,
            invoice: { status: 'DRAFT' },
          },
          select: {
            id: true,
            addOnServiceId: true,
            amount: true,
            description: true,
            invoice: { select: { id: true } },
          },
        })

        const updates = draftLineUpdates(
          draftLineItems,
          {
            clientRate: updatedJob.clientRate,
            date: updatedJob.date,
            clientName: updatedJob.location.client.name,
            // A flat-rate month carries one line for the whole month, attached
            // to the first clean · so it looks exactly like a per-clean line.
            billsMonthly:
              (currentJob.schedule?.clientPayType ?? currentJob.location.client.billingType) === 'FLAT_RATE',
          },
          { rate: rateChanged, date: dateChanged },
        )

        for (const update of updates) {
          const { id, ...data } = update
          await tx.invoiceLineItem.update({ where: { id }, data })
        }

        // Only the invoices we actually touched need their total rebuilt.
        const touched = new Set(updates.map(u => u.id))
        const invoiceIds = Array.from(new Set(
          draftLineItems.filter(item => touched.has(item.id)).map(item => item.invoice.id)
        ))
        for (const invoiceId of invoiceIds) {
          await recalculateDraftInvoiceTotal(invoiceId, tx)
        }
      }

      return { job: updatedJob, isBeingCancelled }
    }, {
      maxWait: 10000, // 10 seconds max wait for transaction slot
      timeout: 30000, // 30 seconds max for the entire transaction
    })

    // Handle error responses from inside the transaction
    if ('error' in result && result.error) {
      return createErrorResponse(result.error, result.status || 400, 'CONSTRAINT_ERROR')
    }

    const { job, isBeingCancelled } = result
    if (!job) {
      // Unreachable: every branch above either returns a job or an error. Said
      // out loud rather than cast away · this was a conditional-type assertion
      // that silently became `never` the moment the union changed shape.
      return createErrorResponse('Failed to update job', 500, 'INTERNAL_ERROR')
    }

    // Revalidate all job-related pages
    revalidateJobPages(job.location.client.id)
    if (isBeingCancelled) {
      revalidateInvoicePages(job.location.client.id)
    }

    // Trigger cascading updates (fire-and-forget — only does cache revalidation, not critical DB writes)
    cascadeJobUpdate(job.id, 'update', job.subcontractorId || null, job.location.client.id)
      .catch((err) => logger.error('[cascadeJobUpdate] Error after job update:', err))

    return NextResponse.json(job)
  } catch (error) {
    return handleApiError(error, 'Failed to update job')
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try {
    await requireAuth()

    const resolvedParams = await Promise.resolve(params)

    // Get job with location info before deleting (for revalidation)
    const jobToDelete = await prisma.job.findUnique({
      where: { id: resolvedParams.id },
      include: {
        location: {
          include: {
            client: true,
          },
        },
        invoiceLineItems: {
          include: {
            invoice: {
              select: { id: true, status: true },
            },
          },
        },
        vendorPaymentLineItems: {
          select: { id: true },
        },
        paymentLineItems: {
          select: { id: true },
        },
      },
    })

    if (!jobToDelete) {
      return createErrorResponse('Job not found', 404, 'NOT_FOUND')
    }

    if (hasFinalInvoice(jobToDelete.invoiceLineItems)) {
      return createErrorResponse(
        'Cannot delete a job that is on a sent or paid invoice. Void or reset the invoice first.',
        400,
        'CONSTRAINT_ERROR'
      )
    }

    if (jobToDelete.vendorPaymentLineItems.length > 0) {
      return createErrorResponse(
        'Cannot delete a job that has been paid to a vendor. Void or remove the vendor payment first.',
        400,
        'CONSTRAINT_ERROR'
      )
    }

    // Vendor payments were guarded here and cleaner payments were not, so
    // deleting a clean the cleaner had been paid for went through silently and
    // took the payment's record of it along. The guard now matches.
    if (jobToDelete.paymentLineItems.length > 0) {
      return createErrorResponse(
        'Cannot delete a job that has been paid to a cleaner. Undo the payment first.',
        400,
        'CONSTRAINT_ERROR'
      )
    }

    const deletedSubcontractorId = jobToDelete.subcontractorId
    const deletedClientId = jobToDelete.location.client.id

    await prisma.$transaction(async (tx) => {
      const draftInvoiceIds = Array.from(new Set(
        jobToDelete.invoiceLineItems
          .filter(item => item.invoice?.status === 'DRAFT')
          .map(item => item.invoice!.id)
      ))

      if (draftInvoiceIds.length > 0) {
        await tx.invoiceLineItem.deleteMany({
          where: {
            jobId: resolvedParams.id,
            invoiceId: { in: draftInvoiceIds },
          },
        })

        for (const invoiceId of draftInvoiceIds) {
          await recalculateDraftInvoiceTotal(invoiceId, tx)
        }
      }

      await tx.job.delete({
        where: { id: resolvedParams.id },
      })
    })

    // Revalidate all job-related pages
    revalidateJobPages(deletedClientId)

    // Trigger cascading updates (fire-and-forget)
    cascadeJobUpdate(resolvedParams.id, 'delete', deletedSubcontractorId || null, deletedClientId)
      .catch((err) => logger.error('[cascadeJobUpdate] Error after job delete:', err))

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'Failed to delete job')
  }
}
