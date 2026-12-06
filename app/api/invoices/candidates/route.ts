import { NextResponse } from "next/server"
import { logger } from "@/lib/logger"
import { requireAuth } from '@/lib/auth'
import { invoiceCandidates } from '@/lib/invoice-candidates'

export const dynamic = 'force-dynamic'

/**
 * GET /api/invoices/candidates?start=YYYY-MM-DD&end=YYYY-MM-DD
 *
 * Invoice candidates for a billing period, built WITHOUT creating any
 * database records (lib/invoice-candidates.ts). This powers the Invoice
 * Review Queue.
 *
 * Each candidate represents one client's expected invoice for the period,
 * with computed line items, exceptions, and status.
 */
export async function GET(request: Request) {
  try {
    // Defence in depth. These read routes were protected by middleware alone,
    // so any change to the matcher · or any path that reaches the handler
    // another way · exposed client and financial data with nothing else in the
    // way. The session check belongs with the data, not only in front of it.
    await requireAuth()

    const { searchParams } = new URL(request.url)
    const startParam = searchParams.get('start')
    const endParam = searchParams.get('end')

    if (!startParam || !endParam) {
      return NextResponse.json(
        { error: 'start and end query parameters are required (YYYY-MM-DD)' },
        { status: 400 }
      )
    }

    const periodStart = new Date(startParam + 'T00:00:00')
    const periodEnd = new Date(endParam + 'T23:59:59.999')

    if (isNaN(periodStart.getTime()) || isNaN(periodEnd.getTime())) {
      return NextResponse.json(
        { error: 'Invalid date format. Use YYYY-MM-DD.' },
        { status: 400 }
      )
    }

    const body = await invoiceCandidates({ startParam, endParam, periodStart, periodEnd })
    return NextResponse.json(body, {
      headers: {
        // Not cached anywhere. With s-maxage=15, stale-while-revalidate=60 a
        // client invoiced a moment ago still came back READY for up to 75
        // seconds, so the Invoices list showed it twice: as the sent invoice
        // and again under "To send" (found in the Nov 17 test round).
        'Cache-Control': 'private, no-store',
      },
    })
  } catch (error) {
    logger.error('Invoice candidates error:', error)
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Failed to generate invoice candidates' },
      { status: 500 }
    )
  }
}
