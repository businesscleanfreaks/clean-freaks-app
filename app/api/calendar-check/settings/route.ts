import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { calendarAddress, saveCalendarAddress, CalendarCheckError } from '@/lib/google-calendar/check'

export const dynamic = 'force-dynamic'

/** Whether the secret address is set. The address itself is never sent back. */
export async function GET() {
  try {
    await requireAuth()
    return NextResponse.json({ configured: !!(await calendarAddress()) })
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    logger.error('Calendar check settings failed:', error)
    return NextResponse.json({ error: 'Failed to load the calendar check settings' }, { status: 500 })
  }
}

const body = z.object({ icsUrl: z.string().trim().max(500).nullable() })

/** Save (or clear, with null) the calendar's secret iCal address, encrypted. */
export async function PUT(request: Request) {
  try {
    await requireAuth()
    const parsed = body.safeParse(await request.json())
    if (!parsed.success) return NextResponse.json({ error: 'Paste the secret address.' }, { status: 400 })
    await saveCalendarAddress(parsed.data.icsUrl || null)
    return NextResponse.json({ configured: !!parsed.data.icsUrl })
  } catch (error) {
    if (error instanceof CalendarCheckError) return NextResponse.json({ error: error.message }, { status: error.status })
    if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    logger.error('Saving the calendar address failed:', error)
    return NextResponse.json({ error: 'Failed to save the address' }, { status: 500 })
  }
}
