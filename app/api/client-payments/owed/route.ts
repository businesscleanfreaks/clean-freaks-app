import { NextResponse } from 'next/server'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { businessToday } from '@/lib/business-time'
import { clientsOwing } from '@/lib/client-payments-db'

export const dynamic = 'force-dynamic'

/** The "who owes us" list: every client with a sent invoice that still owes money. */
export async function GET() {
  try {
    await requireAuth()
    return NextResponse.json(await clientsOwing(businessToday()), { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    logger.error('Failed to load who owes:', error)
    return NextResponse.json({ error: 'Failed to load who owes' }, { status: 500 })
  }
}
