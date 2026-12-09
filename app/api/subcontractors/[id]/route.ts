import { NextResponse } from "next/server"
import { prisma } from "@/lib/db"
import { requireAuth } from "@/lib/auth"
import { logger, getErrorMessage } from "@/lib/logger"

export const dynamic = 'force-dynamic'

// No GET: nothing called it, and it was a fourth copy of the cleaner pay
// calculation (review, Dec 8). The screens read /api/payables/data and
// /api/cleaners/data.

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAuth()
    const { id } = await params
    const body = await request.json()

    const allowedFields = [
      'name', 'phone', 'email', 'notes', 'teamMembers',
      'paymentCadence', 'paymentCadenceNotes', 'excludeClientIds',
      'isActive', 'fastPay',
      // Josh 2026-08-26: whether this team invoices us at all, and the day of
      // the month we pay them by no matter what.
      'invoicesUs', 'payByDay',
      // Profile fields. `taxIdLast4` is deliberately the ONLY part of a tax ID
      // this app stores — see the migration for why.
      'legalName', 'taxIdType', 'taxIdLast4', 'profileNotes', 'w9OnFile'
    ]

    const data: Record<string, unknown> = {}
    for (const field of allowedFields) {
      if (field in body) {
        data[field] = body[field]
      }
    }

    // A pay-by day has to exist in every month, February included.
    if ('payByDay' in data) {
      const day = Number(data.payByDay)
      if (!Number.isFinite(day) || day < 1 || day > 28) {
        return NextResponse.json(
          { error: 'Pay-by day must be between 1 and 28' },
          { status: 400 },
        )
      }
      data.payByDay = Math.trunc(day)
    }
    if ('invoicesUs' in data) {
      data.invoicesUs = Boolean(data.invoicesUs)
    }

    // Only the last four digits, and only the two kinds the IRS asks about.
    if ('taxIdLast4' in data && data.taxIdLast4 != null) {
      const last4 = String(data.taxIdLast4).trim()
      if (!/^\d{4}$/.test(last4)) {
        return NextResponse.json(
          { error: 'Enter only the last four digits of the tax ID.' },
          { status: 400 },
        )
      }
      data.taxIdLast4 = last4
    }
    if ('taxIdType' in data && data.taxIdType != null && data.taxIdType !== '') {
      if (!['SSN', 'EIN'].includes(String(data.taxIdType))) {
        return NextResponse.json({ error: 'Tax ID type must be SSN or EIN.' }, { status: 400 })
      }
    }

    // Validate paymentCadence value
    if (data.paymentCadence) {
      const validCadences = ['IMMEDIATE', 'AFTER_CLIENT_PAYS', 'END_OF_MONTH', 'SEMI_MONTHLY', 'RESIDENTIAL_7_DAY', 'COMMERCIAL_CLIENT_PAID_OR_7TH', 'ON_CLEANER_INVOICE']
      if (!validCadences.includes(data.paymentCadence as string)) {
        return NextResponse.json({ error: 'Invalid payment cadence' }, { status: 400 })
      }
    }

    const updated = await prisma.subcontractor.update({
      where: { id },
      data,
    })

    return NextResponse.json(updated)
  } catch (error) {
    logger.error("Subcontractor update error:", error)
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 }
    )
  }
}

// DELETE — permanently delete subcontractor (only if no linked history)
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAuth()
    const { id } = await params

    // Safety check: count linked records
    const [jobCount, scheduleCount, paymentCount] = await Promise.all([
      prisma.job.count({ where: { subcontractorId: id } }),
      prisma.schedule.count({ where: { subcontractorId: id } }),
      prisma.subcontractorPayment.count({ where: { subcontractorId: id } }),
    ])

    const totalLinked = jobCount + scheduleCount + paymentCount

    if (totalLinked > 0) {
      return NextResponse.json(
        {
          error: 'Cannot delete: this cleaner has linked history',
          details: {
            jobs: jobCount,
            schedules: scheduleCount,
            payments: paymentCount,
          },
        },
        { status: 409 }
      )
    }

    await prisma.subcontractor.delete({ where: { id } })

    return NextResponse.json({ success: true })
  } catch (error) {
    logger.error("Subcontractor delete error:", error)
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 }
    )
  }
}
