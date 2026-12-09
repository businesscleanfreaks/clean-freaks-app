import { NextResponse } from 'next/server'
import { logger } from '@/lib/logger'
import { authorizeCron } from '@/lib/cron-auth'
import { alertOperationalIssue } from '@/lib/error-alerting'
import { deactivateStartedStops } from '@/lib/pause'

export const dynamic = 'force-dynamic'

export async function POST(request: Request) {
  if (!authorizeCron(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }
  try {
    // Nothing is marked "completed" any more: a scheduled clean counts as
    // done once its day has come, unless cancelled (lib/business-time.ts
    // hasHappened, week 3). This run only switches off clients whose stop day
    // has come.
    const stopped = await deactivateStartedStops()

    return NextResponse.json({ 
      success: true,
      message: `Stopped ${stopped} client(s)`,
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
