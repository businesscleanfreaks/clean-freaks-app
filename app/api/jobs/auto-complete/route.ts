import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import { businessNow } from '@/lib/business-time'
import { authorizeCron } from '@/lib/cron-auth'
import { alertOperationalIssue } from '@/lib/error-alerting'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  if (!authorizeCron(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    // Auto-complete jobs in the past that are still scheduled
    // Los Angeles' today: this runs at 05:00 UTC, which is still the
    // evening before in Los Angeles (audit CF-05).
    const today = businessNow()
    today.setHours(0, 0, 0, 0)

    const result = await prisma.job.updateMany({
      where: {
        date: {
          lt: today,
        },
        status: 'SCHEDULED',
        // Not a stopped schedule's cleans: those are not work that happened
        // (audit #12). One-offs have no schedule and still complete.
        OR: [{ scheduleId: null }, { schedule: { isActive: true } }],
      },
      data: {
        status: 'COMPLETED',
      },
    })

    return NextResponse.json({ 
      success: true,
      message: `Auto-completed ${result.count} past job(s)`,
      count: result.count
    })
  } catch (error) {
    logger.error('Error auto-completing jobs:', error)
    await alertOperationalIssue('cron:auto-complete failed', error)
    const errorMessage = error instanceof Error ? error.message : 'Failed to auto-complete jobs'
    return NextResponse.json(
      { error: errorMessage },
      { status: 500 }
    )
  }
}

export const GET = POST
