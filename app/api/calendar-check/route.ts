import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { businessTodayKey } from '@/lib/business-time'
import { checkMonth, CalendarCheckError } from '@/lib/google-calendar/check'

export const dynamic = 'force-dynamic'

/**
 * GET /api/calendar-check?month=yyyy-MM
 *
 * The app's visits against Google Calendar for a month (business rule 27).
 * Read only: nothing is changed on either side.
 */
export async function GET(request: Request) {
  try {
    await requireAuth()
    const month = new URL(request.url).searchParams.get('month') || businessTodayKey().slice(0, 7)
    return NextResponse.json(await checkMonth(month), { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    if (error instanceof CalendarCheckError) return NextResponse.json({ error: error.message }, { status: error.status })
    if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    logger.error('Calendar check failed:', error)
    return NextResponse.json({ error: 'The calendar check failed. Try again in a minute.' }, { status: 500 })
  }
}
