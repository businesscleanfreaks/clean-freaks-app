import { NextResponse } from 'next/server'
import { z } from 'zod'
import { invalidateReconciliationCache } from '@/lib/operational-reconciliation'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { revalidateSchedulePages } from '@/lib/revalidate'
import { triggerSystemRefresh } from '@/lib/cascading-updates'
import { pauseSchedule, undoPause, PauseError, type ClientCredit } from '@/lib/pause'

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Dates must be YYYY-MM-DD')

const pauseSchema = z.object({
  pauseFrom: day,
  pauseTo: day.optional().nullable(),
  indefinite: z.boolean().optional().default(false),
  carryForwardRecurringAddOns: z.boolean().optional().default(true),
  breakName: z.string().trim().max(120, 'Break name must be 120 characters or fewer.').optional(),
  // What a flat-rate client is credited: nothing unless chosen (Josh).
  credit: z.enum(['none', 'share', 'custom']).optional(),
  creditAmount: z.number().finite().min(0, 'A credit cannot be negative.').optional().nullable(),
  // A flat-paid cleaner's month: reduced the same way, or by a set amount.
  cleaner: z.enum(['same', 'custom']).optional(),
  cleanerAmount: z.number().finite().min(0, "The cleaner's reduction cannot be negative.").optional().nullable(),
  // The older form of the credit choice, still sent by older screens.
  billing: z.enum(['reduce', 'full']).optional(),
  creditMode: z.enum(['visits', 'days', 'custom']).optional(),
}).superRefine((value, context) => {
  const custom = value.credit ? value.credit === 'custom' : value.billing === 'reduce' && value.creditMode === 'custom'
  if (custom && !value.creditAmount) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['creditAmount'], message: 'Enter a credit amount greater than zero.' })
  }
  if (value.cleaner === 'custom' && value.cleanerAmount == null) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['cleanerAmount'], message: "Enter the amount to take off the cleaner's month (0 or more)." })
  }
})

/** The older billing fields as a credit choice: full is no credit, a custom amount is custom, anything else a share. */
function creditFrom(data: z.infer<typeof pauseSchema>): ClientCredit | undefined {
  if (data.credit) return data.credit
  if (!data.billing) return undefined
  if (data.billing === 'full') return 'none'
  return data.creditMode === 'custom' ? 'custom' : 'share'
}

async function afterChange(scheduleId: string) {
  const schedule = await prisma.schedule.findUnique({
    where: { id: scheduleId },
    select: { location: { select: { clientId: true } } },
  })
  if (schedule) revalidateSchedulePages(schedule.location.clientId)
  await triggerSystemRefresh()
}

function failure(error: unknown, fallback: string) {
  if (error instanceof PauseError) return NextResponse.json({ error: error.message }, { status: error.status })
  logger.error(`${fallback}:`, error)
  return NextResponse.json({ error: fallback }, { status: 500 })
}

/**
 * Pause a service: a break with dates, or open-ended (lib/pause.ts).
 */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  // A schedule change must show its new cleans immediately.
  invalidateReconciliationCache()
  try {
    await requireAuth()
    const parsed = pauseSchema.safeParse(await request.json())
    if (!parsed.success) {
      return NextResponse.json({ error: parsed.error.errors[0].message }, { status: 400 })
    }
    const data = parsed.data
    const to = data.indefinite ? null : data.pauseTo ?? null
    if (!data.indefinite && !to) {
      return NextResponse.json({ error: 'Pick the last day of the break, or make the pause open-ended.' }, { status: 400 })
    }
    const result = await pauseSchedule(params.id, {
      from: data.pauseFrom,
      to,
      name: data.breakName,
      credit: creditFrom(data),
      creditAmount: data.creditAmount,
      cleaner: data.cleaner,
      cleanerAmount: data.cleanerAmount,
      carryAddOns: data.carryForwardRecurringAddOns,
    })
    await afterChange(params.id)
    return NextResponse.json({ success: true, ...result, indefinite: to === null })
  } catch (error) {
    return failure(error, 'Failed to pause schedule')
  }
}

/**
 * Undo a pause: the service goes back to how it was before it, and can be
 * paused again.
 */
export async function DELETE(_request: Request, { params }: { params: { id: string } }) {
  invalidateReconciliationCache()
  try {
    await requireAuth()
    const result = await undoPause(params.id)
    await afterChange(params.id)
    return NextResponse.json({ success: true, ...result })
  } catch (error) {
    return failure(error, 'Failed to undo the pause')
  }
}
