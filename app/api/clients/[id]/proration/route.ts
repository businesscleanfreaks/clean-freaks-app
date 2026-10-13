import { NextResponse } from 'next/server'
import { businessNow } from '@/lib/business-time'
import { startOfMonth, endOfMonth } from 'date-fns'
import { computeClientProration } from '@/lib/proration'
import { logger } from '@/lib/logger'
import { requireAuth } from '@/lib/auth'

export const dynamic = 'force-dynamic'

/**
 * GET /api/clients/[id]/proration?month=YYYY-MM
 * Per-location flat-rate proration for the month (missed cleans → suggested credit).
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> | { id: string } }) {
  try {
    // Defence in depth. These read routes were protected by middleware alone,
    // so any change to the matcher · or any path that reaches the handler
    // another way · exposed client and financial data with nothing else in the
    // way. The session check belongs with the data, not only in front of it.
    await requireAuth()

    const { id } = await Promise.resolve(params)
    const monthParam = new URL(request.url).searchParams.get('month')

    let monthStart: Date
    let monthEnd: Date
    if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
      const [y, m] = monthParam.split('-').map(Number)
      monthStart = new Date(Date.UTC(y, m - 1, 1, 12, 0, 0))
      monthEnd = new Date(Date.UTC(y, m, 0, 12, 0, 0))
    } else {
      monthStart = startOfMonth(businessNow())
      monthEnd = endOfMonth(businessNow())
    }

    const rows = await computeClientProration(id, monthStart, monthEnd)
    const totalCredit = rows.reduce((sum, r) => sum + r.credit, 0)
    return NextResponse.json({ rows, totalCredit })
  } catch (error) {
    logger.error('Error computing proration:', error)
    return NextResponse.json({ error: 'Failed to compute proration' }, { status: 500 })
  }
}
