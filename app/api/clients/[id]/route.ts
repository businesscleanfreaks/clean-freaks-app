import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { revalidateClientPages } from '@/lib/revalidate'
import { updateClientSchema } from '@/lib/validations'
import { logger } from '@/lib/logger'
import { requireAuth } from '@/lib/auth'
import { parseDateOnlyForStorage } from '@/lib/date-only'
import {
  cadenceOverrideForClientPaymentRule,
  propertyTypeForClientPaymentRule,
} from '@/lib/client-payment-rules'
import { getPayoutSettings } from '@/lib/payout-settings'
import { businessDayKey, businessNow, businessTodayKey } from '@/lib/business-time'
import { stopClient, restartClient, hasClientStop, PauseError } from '@/lib/pause'
import { z } from 'zod'

const stopRestartDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD')
const stopRestartSchema = z.object({
  stopFrom: stopRestartDay.optional(),
  restartFrom: stopRestartDay.optional(),
})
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
          // The Billing card shows what is still owed on a part-paid invoice.
          paymentApplications: { select: { amount: true, fee: true } },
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

    // Stopping or restarting the client (lib/pause.ts): the dates come with
    // the request, today in Los Angeles when not given.
    const isActiveChanging = clientData.isActive !== undefined
    let previousIsActive: boolean | undefined
    // A stop set for a later day leaves the client active until then
    // (lib/pause.ts), so "stopped" means a stop is set, begun or not.
    let stopSet = false

    if (isActiveChanging) {
      const existing = await prisma.client.findUnique({
        where: { id: params.id },
        select: { isActive: true },
      })
      previousIsActive = existing?.isActive ?? true
      stopSet = await hasClientStop(params.id)
    }
    const isStopping = isActiveChanging && previousIsActive === true && !stopSet && clientData.isActive === false
    const isRestarting = isActiveChanging && (previousIsActive === false || stopSet) && clientData.isActive === true
    const dates = stopRestartSchema.safeParse(body)
    if (!dates.success) {
      return NextResponse.json({ error: dates.error.errors[0].message }, { status: 400 })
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
          // Stopping and restarting set this themselves, after their checks.
          ...(isActiveChanging ? { isActive: previousIsActive } : {}),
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

    let stopSummary: Awaited<ReturnType<typeof stopClient>> | null = null
    let restartSummary: Awaited<ReturnType<typeof restartClient>> | null = null
    try {
      if (isStopping) stopSummary = await stopClient(params.id, { from: dates.data.stopFrom })
      if (isRestarting) restartSummary = await restartClient(params.id, dates.data.restartFrom ?? businessTodayKey())
    } catch (error) {
      if (error instanceof PauseError) return NextResponse.json({ error: error.message }, { status: error.status })
      throw error
    }
    if (stopSummary) logger.info(`[stopClient] ${params.id}: ${stopSummary.paused} services paused, ${stopSummary.oneOffsRemoved} one-off visits removed`)
    if (restartSummary) logger.info(`[restartClient] ${params.id}: ${restartSummary.restarted} services restarted`)

    revalidateClientPages(client.id)

    // Return the stop or restart summary if applicable
    if (isStopping || isRestarting) {
      const refreshedClient = await getClientWithDetails(params.id)
      return NextResponse.json({
        ...(refreshedClient || client),
        _pauseResumeApplied: true,
        _scheduleRegenerationErrors: [],
        _stop: stopSummary,
        _restart: restartSummary,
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
