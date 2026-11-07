import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { saveAlias, CalendarCheckError } from '@/lib/google-calendar/check'

export const dynamic = 'force-dynamic'

const body = z.object({
  key: z.string().trim().min(1).max(300),
  locationId: z.string().uuid().nullable(),
})

/** Tell the check which place a Google Calendar title is, or forget it (locationId null). */
export async function PUT(request: Request) {
  try {
    await requireAuth()
    const parsed = body.safeParse(await request.json())
    if (!parsed.success) return NextResponse.json({ error: 'Pick the place.' }, { status: 400 })
    const aliases = await saveAlias(parsed.data.key, parsed.data.locationId)
    return NextResponse.json({ aliases })
  } catch (error) {
    if (error instanceof CalendarCheckError) return NextResponse.json({ error: error.message }, { status: error.status })
    if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    logger.error('Saving a calendar title failed:', error)
    return NextResponse.json({ error: 'Failed to save' }, { status: 500 })
  }
}
