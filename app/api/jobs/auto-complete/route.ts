import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import { businessNow } from '@/lib/business-time'
import { authorizeCron } from '@/lib/cron-auth'
import { alertOperationalIssue } from '@/lib/error-alerting'
import { completesTonight } from '@/lib/auto-complete'
import { deactivateStartedStops } from '@/lib/pause'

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

    // Only visits the schedule still covers (lib/auto-complete.ts): not after
    // its end date, not inside its pause, not for a client who has stopped.
    // Not a stopped schedule's cleans either (audit #12). One-offs complete.
    const past = await prisma.job.findMany({
      where: { date: { lt: today }, status: 'SCHEDULED' },
      select: {
        id: true,
        date: true,
        location: { select: { client: { select: { isActive: true } } } },
        schedule: { select: { isActive: true, endDate: true, pauseFrom: true, pauseTo: true, pauseKind: true } },
      },
    })
    const ids = past
      .filter(v => completesTonight({ date: v.date, clientActive: v.location.client.isActive, schedule: v.schedule }))
      .map(v => v.id)
    const result = await prisma.job.updateMany({
      where: { id: { in: ids }, status: 'SCHEDULED' },
      data: {
        status: 'COMPLETED',
      },
    })

    // After the cleans are marked: clients whose stop day has come.
    const stopped = await deactivateStartedStops()

    return NextResponse.json({ 
      success: true,
      message: `Auto-completed ${result.count} past job(s)`,
      count: result.count,
      clientsStopped: stopped,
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
