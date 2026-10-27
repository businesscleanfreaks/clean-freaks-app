import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { revalidateClientPages } from '@/lib/revalidate'
import { updateClientSchema } from '@/lib/validations'
import { logger } from '@/lib/logger'
import { requireAuth } from '@/lib/auth'
import { regenerateJobsForSchedule } from '@/lib/regenerate-schedule-jobs'
import { parseDateOnlyForStorage } from '@/lib/date-only'
import { startOfDay } from 'date-fns'
import {
  cadenceOverrideForClientPaymentRule,
  propertyTypeForClientPaymentRule,
} from '@/lib/client-payment-rules'
import { getPayoutSettings } from '@/lib/payout-settings'
import { businessDayKey, businessNow } from '@/lib/business-time'
import { buildClientListFacts } from '@/lib/client-listing-facts'
import { currentMonthPeriod, lastThreeMonthsByClient, monthTotalsByClient } from '@/lib/month-figures'
import { totalsFor } from '@/lib/dashboard-period'

export const dynamic = 'force-dynamic'

async function getClientWithDetails(id: string) {
  const now = businessNow()
  const profileJobsStart = new Date(now)
  profileJobsStart.setDate(profileJobsStart.getDate() - 60)
  profileJobsStart.setHours(0, 0, 0, 0)
  const profileJobsEnd = new Date(now)
  profileJobsEnd.setMonth(profileJobsEnd.getMonth() + 6)
  profileJobsEnd.setHours(23, 59, 59, 999)

  return prisma.client.findUnique({
    where: { id },
    include: {
      // When each photo last changed; the bytes are served by /api/photos.
      photo: { select: { updatedAt: true } },
      locations: {
        include: {
          photo: { select: { updatedAt: true } },
          schedules: {
            include: {
              subcontractor: true,
              recurringAddOnServices: {
                where: { isRecurring: true },
                orderBy: { createdAt: 'desc' },
              },
            },
          },
          jobs: {
            where: {
              date: {
                gte: profileJobsStart,
                lte: profileJobsEnd,
              },
            },
            select: {
              id: true,
              date: true,
              startTime: true,
              startWindowBegin: true,
              startWindowEnd: true,
              status: true,
              invoiced: true,
              scheduleId: true,
              vendorId: true,
              vendorPaid: true,
              clientRate: true,
              subcontractorRate: true,
              notes: true,
              isTrial: true,
              // Names a one-time service on the profile ("Carpet shampoo").
              addOnServices: { select: { description: true } },
              subcontractor: {
                select: {
                  id: true,
                  name: true,
                },
              },
              vendor: {
                select: {
                  id: true,
                  name: true,
                },
              },
              schedule: {
                select: {
                  id: true,
                  frequency: true,
                  daysOfWeek: true,
                  defaultClientRate: true,
                  defaultSubcontractorRate: true,
                  timeType: true,
                  startTime: true,
                  startWindowBegin: true,
                  startWindowEnd: true,
                },
              },
            },
            orderBy: {
              date: 'desc',
            },
          },
        },
      },
      invoices: {
        select: {
          id: true,
          // The Billing tab's invoice history shows the number and the one date
          // that matters (paid, else sent).
          invoiceNumber: true,
          status: true,
          totalAmount: true,
          dateCreated: true,
          dateSent: true,
          datePaid: true,
          billingPeriodStart: true,
        },
        orderBy: {
          dateCreated: 'desc',
        },
        // The Billing tab lists every invoice; a monthly client has twelve a year.
        take: 240,
      },
      clientNotes: {
        orderBy: [{ isPinned: 'desc' }, { createdAt: 'desc' }],
      },
      _count: {
        select: {
          locations: true,
        },
      },
    },
  })
}

/**
 * The status facts the Clients list shows for this client, worked out the same
 * way (lib/client-listing-facts.ts), so the list and the profile never
 * disagree about whether a client is recurring, paused or inactive.
 */
async function listingFor(client: NonNullable<Awaited<ReturnType<typeof getClientWithDetails>>>) {
  const todayKey = businessDayKey(new Date()) as string
  const today = new Date(`${todayKey}T12:00:00.000Z`)
  const dayStart = new Date(`${todayKey}T00:00:00.000Z`)
  const locationIds = client.locations.map(l => l.id)
  const live = { locationId: { in: locationIds }, status: { not: 'CANCELLED' } }
  const [last, next, nearby] = await Promise.all([
    prisma.job.aggregate({ where: { ...live, date: { lt: dayStart } }, _max: { date: true } }),
    prisma.job.aggregate({ where: { ...live, date: { gte: dayStart } }, _min: { date: true } }),
    prisma.job.findMany({
      where: { ...live, date: { gte: new Date(dayStart.getTime() - 90 * 86400000), lt: new Date(dayStart.getTime() + 180 * 86400000) } },
      select: { date: true, clientRate: true, subcontractor: { select: { name: true } } },
      orderBy: { date: 'asc' },
    }),
  ])
  const listing = buildClientListFacts(
    {
      isActive: client.isActive,
      notes: client.notes,
      billingType: client.billingType,
      schedules: client.locations.flatMap(loc => loc.schedules.map(s => ({ ...s, cleanerName: s.subcontractor?.name ?? null }))),
      lastVisit: last._max.date,
      nextVisit: next._min.date,
      nearbyVisits: nearby.map(v => ({ date: v.date, clientRate: v.clientRate, cleanerName: v.subcontractor?.name ?? null })),
      lastThreeMonths: (await lastThreeMonthsByClient(undefined, [client.id])).get(client.id) ?? 0,
    },
    today,
  )
  // This month's money, the figure the Dashboard and the Clients list show.
  const month = totalsFor(await monthTotalsByClient(currentMonthPeriod(), [client.id]), client.id)
  return { ...listing, month }
}

export async function GET(
  request: Request,
  { params }: { params: { id: string } }
) {
  // Client, contact and money details: behind the session like every other read.
  try { await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  try {
    const client = await getClientWithDetails(params.id)

    if (!client) {
      return NextResponse.json(
        { error: 'Client not found' },
        { status: 404 }
      )
    }

    return NextResponse.json({ ...client, listing: await listingFor(client) }, {
      headers: {
        // Not cached: this is data people edit, and a reload right after an
        // edit was being answered from the browser cache with the old copy.
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (error) {
    logger.error('Error fetching client:', error)
    const errorMessage = error instanceof Error ? error.message : 'Failed to fetch client'
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    )
  }
}

export async function PUT(
  request: Request,
  { params }: { params: { id: string } }
) {
  try { await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  try {
    const body = await request.json()

    const validationResult = updateClientSchema.safeParse(body)
    if (!validationResult.success) {
      return NextResponse.json(
        { error: validationResult.error.errors[0].message },
        { status: 400 }
      )
    }
    
    const { locations, startDate, ...clientData } = validationResult.data
    const paymentRulePresetProvided = Object.prototype.hasOwnProperty.call(
      validationResult.data,
      'paymentRulePreset',
    )
    const presetPropertyType = propertyTypeForClientPaymentRule(clientData.paymentRulePreset)
    if (presetPropertyType) {
      clientData.propertyType = presetPropertyType
    }

    // Detect if this is a pause/resume operation
    const isActiveChanging = clientData.isActive !== undefined
    let previousIsActive: boolean | undefined

    if (isActiveChanging) {
      const existing = await prisma.client.findUnique({
        where: { id: params.id },
        select: { isActive: true },
      })
      previousIsActive = existing?.isActive ?? true
    }

    const payoutDefaults = paymentRulePresetProvided ? await getPayoutSettings() : null

    const client = await prisma.$transaction(async (tx) => {
      if (paymentRulePresetProvided) {
        await tx.schedule.updateMany({
          where: { location: { clientId: params.id } },
          data: {
            paymentCadenceOverride: cadenceOverrideForClientPaymentRule(clientData.paymentRulePreset, {
              residential: payoutDefaults!.residentialPayoutCadence,
              commercial: payoutDefaults!.commercialPayoutCadence,
            }),
          },
        })
      }

      const updatedClient = await tx.client.update({
        where: { id: params.id },
        data: {
          ...clientData,
          ...(startDate !== undefined && { startDate: parseDateOnlyForStorage(startDate) }),
        },
        include: {
          locations: {
            include: {
              schedules: {
                include: { subcontractor: true },
              },
            },
          },
        },
      })

      return updatedClient
    })

    const isPausing = isActiveChanging && previousIsActive === true && clientData.isActive === false
    const isResuming = isActiveChanging && previousIsActive === false && clientData.isActive === true
    let regenerationErrors: Array<{scheduleId: string, error: string}> = []

    if (isPausing) {
      // Cancel all future SCHEDULED jobs for this client
      const now = startOfDay(businessNow())
      await prisma.job.updateMany({
        where: {
          location: { clientId: params.id },
          status: 'SCHEDULED',
          date: { gte: now },
          invoiced: false,
        },
        data: { status: 'CANCELLED' },
      })

      // Deactivate all schedules
      for (const location of client.locations) {
        await prisma.schedule.updateMany({
          where: { locationId: location.id },
          data: { isActive: false },
        })
      }

      logger.info(`[pauseClient] Paused client ${params.id}: cancelled future jobs and deactivated schedules`)
    }

    if (isResuming) {
      // First, clean up stale future jobs from the pause
      // so regeneration doesn't hit unique constraint violations
      const now = startOfDay(businessNow())
      const locationIds = client.locations.map(l => l.id)

      try {
        // Find all CANCELLED+SCHEDULED future uninvoiced jobs for cleanup
        const jobsToClean = await prisma.job.findMany({
          where: {
            location: { id: { in: locationIds } },
            status: { in: ['CANCELLED', 'SCHEDULED'] },
            date: { gte: now },
            invoiced: false,
            subcontractorPaid: false,
          },
          select: { id: true },
        })

        if (jobsToClean.length > 0) {
          const jobIds = jobsToClean.map(j => j.id)

          // Payment line items are deliberately NOT deleted here. This used to
          // remove them to satisfy a NOT NULL foreign key; the key is now SET
          // NULL, so a line keeps its money and its own description even if the
          // clean goes. These jobs are filtered to unpaid ones anyway, so there
          // should be none · and if there is one, destroying it is the last
          // thing we want.

          // Delete related add-on services linked to these jobs
          await prisma.addOnService.deleteMany({
            where: { jobId: { in: jobIds } },
          })

          // Now delete the jobs themselves
          const cleanedUp = await prisma.job.deleteMany({
            where: { id: { in: jobIds } },
          })
          logger.info(`[resumeClient] Cleaned up ${cleanedUp.count} future jobs for client ${params.id}`)
        }
      } catch (cleanupError) {
        logger.error(`[resumeClient] Non-fatal cleanup error for ${params.id}:`, cleanupError)
        // Continue anyway — regeneration may still work if the constraint issue was elsewhere
      }

      // Reactivate all schedules and regenerate jobs
      const allScheduleIds: string[] = []

      for (const location of client.locations) {
        await prisma.schedule.updateMany({
          where: { locationId: location.id },
          data: { isActive: true },
        })

        // Get ALL schedules for this location (not just updated ones)
        const schedules = await prisma.schedule.findMany({
          where: { locationId: location.id, isActive: true },
          select: { id: true },
        })
        allScheduleIds.push(...schedules.map(s => s.id))
      }

      for (const scheduleId of allScheduleIds) {
        try {
          await regenerateJobsForSchedule(scheduleId)
        } catch (regenError) {
          const errorMsg = regenError instanceof Error ? regenError.message : String(regenError)
          regenerationErrors.push({scheduleId, error: errorMsg})
          logger.error(`[resumeClient] Failed to regenerate schedule ${scheduleId}:`, regenError)
        }
      }

      if (regenerationErrors.length > 0 && regenerationErrors.length === allScheduleIds.length) {
        // CRITICAL: If ALL schedules failed, revert the client back to paused state
        // to avoid leaving the client in an inconsistent state
        await prisma.client.update({
          where: { id: params.id },
          data: { isActive: false },
        })
        
        // Also deactivate the schedules we just activated
        for (const location of client.locations) {
          await prisma.schedule.updateMany({
            where: { locationId: location.id },
            data: { isActive: false },
          })
        }

        logger.error(`[resumeClient] Failed to resume client ${params.id}: all schedule regenerations failed. Client reverted to paused state.`)
        return NextResponse.json(
          {
            error: 'Failed to resume client. Schedule regeneration failed. Client remains paused. Please try again.',
            details: {
              failedSchedules: regenerationErrors,
              totalSchedules: allScheduleIds.length,
            }
          },
          { status: 500 }
        )
      }

      logger.info(`[resumeClient] Resumed client ${params.id}: reactivated ${allScheduleIds.length} schedules (${regenerationErrors.length} errors)`)
    }

    revalidateClientPages(client.id)

    // Return pause/resume summary if applicable
    if (isPausing || isResuming) {
      const refreshedClient = await getClientWithDetails(params.id)
      return NextResponse.json({
        ...(refreshedClient || client),
        _pauseResumeApplied: true,
        _scheduleRegenerationErrors: regenerationErrors,
      })
    }

    return NextResponse.json(client)
  } catch (error) {
    logger.error('Error updating client:', error)
    const errorMessage = error instanceof Error ? error.message : 'Failed to update client'
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    )
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: { id: string } }
) {
  try { await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  try {
    const client = await prisma.client.findUnique({
      where: { id: params.id },
      select: { id: true, name: true },
    })

    if (!client) {
      return NextResponse.json(
        { error: 'Client not found' },
        { status: 404 }
      )
    }

    // Safety check: only final financial history blocks permanent deletion.
    // Draft invoices, generated schedules, and generated jobs should not make
    // a test/imported client impossible to clean up.
    const [finalInvoiceCount, paymentLineCount, vendorPaymentLineCount] = await prisma.$transaction([
      prisma.invoice.count({
        where: {
          clientId: params.id,
          status: { in: ['SENT', 'PAID'] },
        },
      }),
      prisma.subcontractorPaymentLineItem.count({
        where: { job: { location: { clientId: params.id } } },
      }),
      prisma.vendorPaymentLineItem.count({
        where: {
          OR: [
            {
              addOnService: {
                OR: [
                  { job: { location: { clientId: params.id } } },
                  { schedule: { location: { clientId: params.id } } },
                ],
              },
            },
            { job: { location: { clientId: params.id } } },
          ],
        },
      }),
    ])

    const protectedHistoryCount = finalInvoiceCount + paymentLineCount + vendorPaymentLineCount

    if (protectedHistoryCount > 0) {
      return NextResponse.json(
        {
          error: 'Cannot delete: this client has sent/paid invoices or payment history. Archive it, or void/remove that final history first.',
          details: {
            finalInvoices: finalInvoiceCount,
            cleanerPayments: paymentLineCount,
            vendorPayments: vendorPaymentLineCount,
          },
        },
        { status: 409 }
      )
    }

    // Safe to permanently delete. Schema cascades draft/generated records.
    await prisma.client.delete({ where: { id: params.id } })

    // Revalidate all client-related pages
    revalidateClientPages()

    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error('Error deleting client:', error)
    const errorMessage = error instanceof Error ? error.message : 'Failed to delete client'
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    )
  }
}
