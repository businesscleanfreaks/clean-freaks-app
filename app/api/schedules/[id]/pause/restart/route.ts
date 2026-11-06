import { NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidateReconciliationCache } from '@/lib/operational-reconciliation'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { revalidateSchedulePages } from '@/lib/revalidate'
import { triggerSystemRefresh } from '@/lib/cascading-updates'
import { restartPause, PauseError } from '@/lib/pause'

const restartSchema = z.object({
  restartDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick the restart date'),
})

/**
 * Set the restart of an open-ended pause: visits come back from that date
 * only, on the service's usual weeks, with its skips (lib/pause.ts).
 */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  invalidateReconciliationCache()
  try {
    await requireAuth()
    const parsed = restartSchema.safeParse(await request.json())
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0].message }, { status: 400 })
    }
    const result = await restartPause(params.id, parsed.data.restartDate)
    const schedule = await prisma.schedule.findUnique({
      where: { id: params.id },
      select: { location: { select: { clientId: true } } },
    })
    if (schedule) revalidateSchedulePages(schedule.location.clientId)
    await triggerSystemRefresh()
    return NextResponse.json({ success: true, ...result })
  } catch (error) {
    if (error instanceof PauseError) return NextResponse.json({ error: error.message }, { status: error.status })
    logger.error('Failed to set the restart:', error)
    return NextResponse.json({ error: 'Failed to set the restart' }, { status: 500 })
  }
}
