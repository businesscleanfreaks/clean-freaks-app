import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth'
import { handleApiError } from '@/lib/api-error-handler'
import { finalizeTargets } from '@/lib/invoice-finalize'
import { flatBillingGroups } from '@/lib/flat-rate-groups'

// Finalize a preview invoice by marking its jobs as invoiced
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAuth()

    const { id } = await params

    // Get the invoice with its line items
    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: {
        lineItems: {
          include: {
            job: {
              select: {
                id: true,
                scheduleId: true,
                date: true,
                schedule: { select: { clientPayType: true } },
              },
            },
          },
        },
        client: true,
        coverage: true,
      },
    })

    if (!invoice) {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
    }

    // What this invoice actually bills for. The schedule-month sweep below
    // exists for flat-rate months, where one line covers every clean · it used
    // to run for per-clean schedules too, stamping the cleans the reviewer had
    // taken OFF the invoice as billed. See lib/invoice-finalize.ts.
    const targets = finalizeTargets(
      invoice.lineItems.map((item) => ({
        jobId: item.jobId,
        job: item.job
          ? {
              id: item.job.id,
              scheduleId: item.job.scheduleId,
              date: item.job.date,
              billsMonthly: item.job.schedule?.clientPayType === 'FLAT_RATE',
            }
          : null,
      }))
    )

    // A flat month this invoice covers bills every clean in it, on every
    // interval of the service. Its "Monthly Cleaning" line has no clean of its
    // own, so without the coverage record none of them were marked billed and
    // the month kept coming back (audit #1). See lib/invoice-coverage.ts.
    const coveredFlat = invoice.coverage.filter((entry) => entry.kind === 'FLAT_MONTH')
    const coveredScheduleMonths = coveredFlat.length > 0
      ? await (async () => {
          const groups = await prisma.schedule.findMany({
            where: { id: { in: coveredFlat.map((entry) => entry.scheduleId) } },
            select: { id: true, locationId: true },
          })
          const atLocations = await prisma.schedule.findMany({
            where: { locationId: { in: groups.map((g) => g.locationId) }, isActive: true, clientPayType: 'FLAT_RATE' },
          })
          return coveredFlat.flatMap((entry) => {
            const location = groups.find((g) => g.id === entry.scheduleId)?.locationId
            const siblings = atLocations.filter((s) => s.locationId === location)
            const groupOf = flatBillingGroups(siblings)
            const [y, m] = entry.month.split('-').map(Number)
            const monthStart = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0))
            const monthEnd = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999))
            return siblings
              .filter((s) => (groupOf.get(s.id) ?? s.id) === entry.scheduleId)
              .map((s) => ({ scheduleId: s.id, monthStart, monthEnd }))
          })
        })()
      : []
    const scheduleMonths = [...targets.scheduleMonths, ...coveredScheduleMonths]

    // One transaction: the cleans are marked billed and the invoice becomes a
    // draft together, or neither happens. These were two separate writes.
    const jobIds = await prisma.$transaction(async (tx) => {
      const relatedRecurringJobs = scheduleMonths.length > 0
        ? await tx.job.findMany({
            where: {
              status: { not: 'CANCELLED' },
              OR: scheduleMonths.map((entry) => ({
                scheduleId: entry.scheduleId,
                date: { gte: entry.monthStart, lte: entry.monthEnd },
              })),
            },
            select: { id: true },
          })
        : []

      const ids = [...new Set([...targets.jobIds, ...relatedRecurringJobs.map(job => job.id)])]
      if (ids.length > 0) {
        await tx.job.updateMany({ where: { id: { in: ids } }, data: { invoiced: true } })
      }
      if (invoice.status === 'VOID') {
        await tx.invoice.update({ where: { id }, data: { status: 'DRAFT' } })
      }
      return ids
    })

    return NextResponse.json({ 
      success: true, 
      message: 'Invoice finalized and jobs marked as invoiced',
      jobsMarked: jobIds.length,
    })
  } catch (error) {
    console.error('Error finalizing invoice:', error)
    return handleApiError(error, 'Failed to finalize invoice')
  }
}
