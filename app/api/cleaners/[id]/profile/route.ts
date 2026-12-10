import { NextResponse } from 'next/server'
import { businessTodayKey, endOfBusinessToday, hasHappened } from '@/lib/business-time'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { handleApiError } from '@/lib/api-error-handler'
import { THRESHOLD_1099 } from '@/lib/payouts-1099'
import { cleanerPay, cleanerPayType, ownAddOnTotal } from '@/lib/cleaner-pay'
import { jobPay } from '@/lib/payment-obligations'
import { rangeBounds, type RangeKind } from '@/lib/profile-range'
import { cleanerFileUrl } from '@/lib/cleaner-files'

export const dynamic = 'force-dynamic'

/**
 * Everything the cleaner profile shows: who they are, their accounts, the
 * one-off work, what we have paid them, their contacts, and their tax status.
 *
 * One request rather than six, because the page renders as a whole and the
 * round trips on this link dominate anything the queries cost.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try { await requireAuth() } catch { return NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) }
  try {
    const { id } = await Promise.resolve(params)
    const url = new URL(request.url)
    const period = url.searchParams.get('period') || businessTodayKey().slice(0, 7)
    if (!/^\d{4}-\d{2}$/.test(period)) {
      return NextResponse.json({ error: 'Period must look like 2026-08' }, { status: 400 })
    }
    // Month, quarter, or everything. The anchor month drives all three.
    const kindParam = url.searchParams.get('range')
    const kind: RangeKind =
      kindParam === 'quarter' || kindParam === 'all' ? kindParam : 'month'
    const bounds = rangeBounds(period, kind)

    const [y, m] = period.split('-').map(Number)
    const start = bounds.start ? new Date(`${bounds.start}T00:00:00`) : null
    const end = bounds.end ? new Date(`${bounds.end}T23:59:59.999`) : null
    // The $600 rule is a calendar year regardless of the range being viewed.
    const yearStart = new Date(y, 0, 1)
    const inRange = start && end ? { gte: start, lte: end } : undefined

    const cleaner = await prisma.subcontractor.findUnique({
      where: { id },
      select: {
        id: true, name: true, email: true, phone: true, notes: true,
        isActive: true, createdAt: true, invoicesUs: true, payByDay: true,
        w9OnFile: true,
        legalName: true, taxIdType: true, taxIdLast4: true, profileNotes: true,
        contacts: { orderBy: { sortOrder: 'asc' } },
        // Which files there are and when each was uploaded; the bytes are
        // served by /api/cleaners/[id]/files.
        files: { select: { kind: true, fileName: true, updatedAt: true } },
      },
    })
    if (!cleaner) return NextResponse.json({ error: 'Cleaner not found' }, { status: 404 })
    const photo = cleaner.files.find(f => f.kind === 'photo')
    const w9 = cleaner.files.find(f => f.kind === 'w9')

    const [jobs, payments, paidThisYear] = await Promise.all([
      prisma.job.findMany({
        where: {
          subcontractorId: id,
          ...(inRange ? { date: inRange } : {}),
          // Same filter the Cleaners table uses, so the two never disagree:
          // work that happened, work due by now, and cancellations with a fee.
          OR: [
            { status: 'COMPLETED' },
            { status: 'SCHEDULED', date: { lte: endOfBusinessToday() } },
            { status: 'CANCELLED', cancellationFee: { gt: 0 } },
          ],
        },
        select: {
          id: true, date: true, status: true, scheduleId: true, subcontractorId: true, locationId: true,
          subcontractorRate: true, subcontractorPaid: true, cancellationFee: true, notes: true,
          location: {
            select: {
              id: true, name: true,
              client: { select: { id: true, name: true, propertyType: true, cleanerPayType: true } },
            },
          },
          schedule: {
            select: {
              frequency: true,
              // How the CLEANER is paid. `clientPayType` is how the client is
              // billed — a different question, and using it here made this page
              // disagree with the Cleaners table.
              subcontractorPayType: true,
              subcontractorId: true, // a substitute is paid per clean (isFlatSubstitute)
              defaultSubcontractorRate: true,
            },
          },
          // Add-ons this cleaner performed are paid on top of the clean.
          addOnServices: { select: { vendorId: true, subcontractorId: true, subcontractorRate: true } },
        },
        orderBy: { date: 'asc' },
      }),
      prisma.subcontractorPayment.findMany({
        where: { subcontractorId: id },
        select: { id: true, datePaid: true, totalAmount: true, paymentMethod: true, notes: true },
        orderBy: { datePaid: 'desc' },
        take: 25,
      }),
      // The $600 rule is a calendar-year total, so it is not the period sum.
      prisma.subcontractorPayment.aggregate({
        where: { subcontractorId: id, datePaid: { gte: yearStart } },
        _sum: { totalAmount: true },
      }),
    ])

    // Group the month's work by account, keeping the visit log the design shows.
    const byAccount = new Map<string, typeof jobs>()
    for (const j of jobs) {
      if (!j.scheduleId) continue
      byAccount.set(j.location.id, [...(byAccount.get(j.location.id) ?? []), j])
    }

    // What the visits owe, exactly as a payment of them records it
    // (lib/cleaner-pay.ts), the same answer as To-do and the Cleaners page.
    const pay = await cleanerPay(jobs)

    const accounts = Array.from(byAccount.entries()).map(([locationId, list]) => {
      const first = list[0]
      const done = list.filter(j => hasHappened(j))
      const skipped = list.filter(j => j.status === 'CANCELLED')
      // As on the Cleaners page: read from the scheduled work; one-off cleans
      // alone are paid per clean.
      const scheduled = list.find(j => j.scheduleId) ?? null
      const flat = !!scheduled && cleanerPayType(scheduled) === 'FLAT_RATE'
      return {
        id: locationId,
        clientId: first.location.client.id,
        clientName: first.location.client.name,
        locationName: first.location.name,
        propertyType: first.location.client.propertyType,
        frequency: first.schedule?.frequency ?? null,
        payType: flat ? 'FLAT_RATE' : 'PER_CLEAN',
        rate: flat
          ? scheduled?.schedule?.defaultSubcontractorRate ?? first.subcontractorRate
          : first.subcontractorRate,
        completedCount: done.length,
        scheduledCount: list.length,
        skippedCount: skipped.length,
        allPaid: list.every(j => j.subcontractorPaid),
        // Once per flat service per month, over any range (lib/cleaner-pay.ts).
        owed: pay.owed(list.map(j => j.id)),
        visits: list.map(j => ({
          id: j.id,
          date: j.date.toISOString(),
          status: j.status,
          amount: j.status === 'CANCELLED' ? j.cancellationFee ?? 0 : j.subcontractorRate || 0,
          note: j.notes,
          paid: j.subcontractorPaid,
        })),
      }
    })

    // One-off work is anything without a schedule.
    const oneOffs = jobs.filter(j => !j.scheduleId).map(j => ({
      id: j.id,
      date: j.date.toISOString(),
      clientName: j.location.client.name,
      note: j.notes,
      // As the payment counts a visit: a cancelled one is its gas fee, add-ons
      // this cleaner did are on top (lib/payment-obligations.ts jobPay).
      amount: jobPay({ ...j, addOnTotal: ownAddOnTotal(j) }),
      paid: j.subcontractorPaid,
    }))

    const yearTotal = paidThisYear._sum.totalAmount ?? 0

    return NextResponse.json(
      {
        cleaner: {
          id: cleaner.id,
          name: cleaner.name,
          email: cleaner.email,
          phone: cleaner.phone,
          isActive: cleaner.isActive,
          since: cleaner.createdAt.toISOString(),
          invoicesUs: cleaner.invoicesUs,
          payByDay: cleaner.payByDay,
          hasPhoto: !!photo,
          // Carries the photo's updatedAt, so a new photo is a new URL.
          photoUrl: cleanerFileUrl(cleaner.id, 'photo', photo?.updatedAt),
          notes: cleaner.profileNotes ?? cleaner.notes,
        },
        range: { kind, start: bounds.start, end: bounds.end },
        accounts,
        oneOffs,
        payments: payments.map(p => ({
          id: p.id,
          date: p.datePaid.toISOString(),
          amount: p.totalAmount,
          method: p.paymentMethod,
          notes: p.notes,
        })),
        contacts: cleaner.contacts,
        tax: {
          w9OnFile: cleaner.w9OnFile,
          w9FileName: w9?.fileName ?? null,
          w9UploadedAt: w9?.updatedAt.toISOString() ?? null,
          legalName: cleaner.legalName,
          taxIdType: cleaner.taxIdType,
          taxIdLast4: cleaner.taxIdLast4,
          paidThisYear: yearTotal,
          year: y,
          over1099Threshold: yearTotal >= THRESHOLD_1099,
          threshold: THRESHOLD_1099,
        },
        owedNow: pay.owed(jobs.map(j => j.id)),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    )
  } catch (error) {
    logger.error('Error loading cleaner profile:', error)
    return handleApiError(error, 'Failed to load the profile')
  }
}
