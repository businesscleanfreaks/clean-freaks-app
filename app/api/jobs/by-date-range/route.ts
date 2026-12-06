import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { handleApiError } from '@/lib/api-error-handler'
import { ensureOperationalDataForDateRange } from '@/lib/operational-reconciliation'
import { requireAuth } from '@/lib/auth'

export const dynamic = 'force-dynamic'
/**
 * Fetches jobs for a specific date range (for lazy loading calendar)
 * GET /api/jobs/by-date-range?start=2025-01-01&end=2025-03-31
 */
export async function GET(request: Request) {
  try {
    // Defence in depth. These read routes were protected by middleware alone,
    // so any change to the matcher · or any path that reaches the handler
    // another way · exposed client and financial data with nothing else in the
    // way. The session check belongs with the data, not only in front of it.
    await requireAuth()

    const { searchParams } = new URL(request.url)
    const startStr = searchParams.get('start')
    const endStr = searchParams.get('end')

    if (!startStr || !endStr) {
      return NextResponse.json(
        { error: 'start and end query parameters are required' },
        { status: 400 }
      )
    }

    // Cleans are stored at noon UTC on their day. A plain "YYYY-MM-DD" read as
    // midnight made start=end=that day return nothing, so adding an add-on
    // from the calendar found no clean and created a second $0 one beside it
    // (audit #14). Date-only bounds cover the whole of both days.
    const dayOnly = /^\d{4}-\d{2}-\d{2}$/
    const startDate = dayOnly.test(startStr) ? new Date(`${startStr}T00:00:00.000Z`) : new Date(startStr)
    const endDate = dayOnly.test(endStr) ? new Date(`${endStr}T23:59:59.999Z`) : new Date(endStr)

    // Validate dates
    if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
      return NextResponse.json(
        { error: 'Invalid date format. Use YYYY-MM-DD' },
        { status: 400 }
      )
    }

    // Keep the API safe for accidental huge requests, while still allowing
    // historical calendar navigation and wider prefetch windows.
    const twoYearsMs = 2 * 365 * 24 * 60 * 60 * 1000
    if (endDate.getTime() - startDate.getTime() > twoYearsMs) {
      return NextResponse.json(
        { error: 'Date range cannot exceed 2 years' },
        { status: 400 }
      )
    }

    // Any viewed range should self-heal from recurring schedules. This keeps
    // historical calendar navigation useful for disputes and backfilled data.
    await ensureOperationalDataForDateRange({ startDate, endDate, surface: 'jobs' })

    const jobs = await prisma.job.findMany({
      where: {
        date: {
          gte: startDate,
          lte: endDate,
        },
      },
      include: {
        location: {
          include: {
            client: true,
          },
        },
        schedule: true,
        subcontractor: true,
        vendor: true,
        addOnServices: true,
        invoiceLineItems: {
          include: {
            invoice: true,
          },
        },
      },
      orderBy: {
        date: 'asc',
      },
    })

    return NextResponse.json(
      { jobs },
      {
        headers: {
          // Not cached: reused for up to a minute, an edit made elsewhere (a break, a payment) showed on the invoice but not here (audit, Dec 5).
          'Cache-Control': 'private, no-store',
        },
      }
    )
  } catch (error) {
    return handleApiError(error, 'Failed to fetch jobs')
  }
}
