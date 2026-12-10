import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { businessTodayKey } from '@/lib/business-time'
import { TRIAL_MARKER } from '@/lib/client-listing-facts'
import { PUT as updateSchedule } from '../route'
import { POST as changeGoingForward } from '../change-going-forward/route'

export const dynamic = 'force-dynamic'

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/
const dayKey = (d: Date) => d.toISOString().slice(0, 10)
const nextDayKey = (d: Date) => dayKey(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 12)))
const rate = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

/**
 * Turn a trial into regular service (week 3 item 12). Josh: it continues
 * without gaps or duplicates.
 *
 * Regular service starts the day after the trial's last day, or today if the
 * trial has already ended, or on a later date given. It is a change going
 * forward from that date, so the trial's cleans keep the trial price, days
 * between an ended trial and today are not filled with cleans that never
 * happened, and no day is booked twice. The client stops being listed as a
 * trial (the TRIAL CLIENT line in its notes goes).
 *
 * Body: { startDate?: "yyyy-MM-dd", defaultClientRate?, defaultSubcontractorRate? }
 */
export async function POST(request: Request, { params }: { params: { id: string } }) {
  await requireAuth()
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>
  const schedule = await prisma.schedule.findUnique({
    where: { id: params.id },
    include: { location: { select: { clientId: true, client: { select: { notes: true } } } } },
  })
  if (!schedule) return NextResponse.json({ error: 'Schedule not found' }, { status: 404 })
  if (!schedule.endDate) return NextResponse.json({ error: 'This schedule has no trial end date.' }, { status: 400 })

  const today = businessTodayKey()
  const dayAfterTrial = nextDayKey(schedule.endDate)
  const start = typeof body.startDate === 'string' ? body.startDate : dayAfterTrial > today ? dayAfterTrial : today
  if (!DAY_KEY.test(start) || start < today) {
    return NextResponse.json({ error: 'Regular service can start today or later.' }, { status: 400 })
  }

  const rates = {
    defaultClientRate: rate(body.defaultClientRate) ?? schedule.defaultClientRate,
    defaultSubcontractorRate: rate(body.defaultSubcontractorRate) ?? schedule.defaultSubcontractorRate,
  }
  const json = (method: string, data: object) => new Request(request.url, { method, body: JSON.stringify(data) })
  // A trial converted before its first clean is simply regular service: the
  // schedule keeps its start and loses its end. Otherwise it is split.
  const res = start <= dayKey(schedule.startDate)
    ? await updateSchedule(json('PUT', { endDate: null, ...rates }), { params })
    : await changeGoingForward(json('POST', {
        locationId: schedule.locationId,
        subcontractorId: schedule.subcontractorId,
        frequency: schedule.frequency,
        daysOfWeek: schedule.daysOfWeek,
        monthlyPattern: schedule.monthlyPattern,
        customDates: schedule.customDates,
        timeType: schedule.timeType,
        startTime: schedule.startTime,
        startWindowBegin: schedule.startWindowBegin,
        startWindowEnd: schedule.startWindowEnd,
        clientPayType: schedule.clientPayType,
        subcontractorPayType: schedule.subcontractorPayType,
        paymentCadenceOverride: schedule.paymentCadenceOverride,
        ...rates,
        startDate: start,
        endDate: null,
      }), { params })
  if (!res.ok) return res

  const notes = schedule.location.client.notes ?? ''
  if (notes.trim().toUpperCase().startsWith(TRIAL_MARKER)) {
    await prisma.client.update({
      where: { id: schedule.location.clientId },
      data: { notes: notes.trim().replace(/^TRIAL CLIENT[^\n]*\n*/i, '') || null },
    })
  }
  return NextResponse.json({ ...(await res.json()), regularFrom: start })
}
