import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { revalidateJobPages, revalidateInvoicePages, revalidateClientPages } from '@/lib/revalidate'
import { z } from 'zod'
import { logger } from '@/lib/logger'
import { cascadeAddOnUpdate } from '@/lib/cascading-updates'
import { requireAuth } from '@/lib/auth'
import { hasFinalInvoice } from '@/lib/invoice-status'

const createAddOnServiceSchema = z.object({
  jobId: z.string().uuid('Invalid job ID').optional().nullable(),
  scheduleId: z.string().uuid('Invalid schedule ID').optional().nullable(),
  description: z.string().min(1, 'Description is required'),
  clientRate: z.number().min(0, 'Client rate must be positive'),
  subcontractorRate: z.number().min(0, 'Subcontractor rate must be positive'),
  frequency: z.string().optional().nullable(),
  isRecurring: z.boolean().optional().default(false),
  outsourcedVendor: z.string().optional().nullable(),
  vendorId: z.string().uuid().optional().nullable(),
  subcontractorId: z.string().uuid().optional().nullable(),
  dayOfWeek: z.number().int().min(0).max(6).optional().nullable(),
})

export async function POST(request: Request) {
  try {
    await requireAuth()
    const body = await request.json()

    const validationResult = createAddOnServiceSchema.safeParse(body)
    if (!validationResult.success) {
      return NextResponse.json(
        { error: validationResult.error.errors[0].message },
        { status: 400 }
      )
    }

    const { jobId, scheduleId, description, clientRate, subcontractorRate, frequency, isRecurring, outsourcedVendor, vendorId, subcontractorId, dayOfWeek } = validationResult.data

    // For recurring add-ons, scheduleId is required
    if (isRecurring && !scheduleId) {
      return NextResponse.json(
        { error: 'Schedule ID is required for recurring add-ons' },
        { status: 400 }
      )
    }

    // For one-time add-ons, jobId is required
    if (!isRecurring && !jobId) {
      return NextResponse.json(
        { error: 'Job ID is required for one-time add-ons' },
        { status: 400 }
      )
    }

    // Extra pay for the cleaner only (week 3 item 2): a one-time add-on with a
    // $0 client price. It never goes on the client's invoice, so a sent invoice
    // doesn't block it. A visit whose pay is already recorded does, or the
    // extra would never be paid.
    const cleanerOnly = !isRecurring && clientRate === 0

    // The clean's DRAFT invoice, if it has one. The add-on goes onto it.
    let draftInvoiceId: string | null = null
    let jobDate: Date | null = null

    // If jobId is provided, check for paid invoice restriction
    if (jobId) {
      const job = await prisma.job.findUnique({
        where: { id: jobId },
        include: {
          invoiceLineItems: {
            include: {
              invoice: true,
            },
          },
        },
      })

      if (!job) {
        return NextResponse.json(
          { error: 'Job not found' },
          { status: 404 }
        )
      }

      if (cleanerOnly && job.subcontractorPaid) {
        return NextResponse.json(
          { error: "This clean's cleaner pay is already paid, so extra pay can't be added to it" },
          { status: 400 }
        )
      }
      if (!cleanerOnly && hasFinalInvoice(job.invoiceLineItems)) {
        return NextResponse.json(
          { error: 'Cannot add add-on service: job has a sent or paid invoice' },
          { status: 400 }
        )
      }
      draftInvoiceId = cleanerOnly ? null : job.invoiceLineItems.find((li) => li.invoice.status === 'DRAFT')?.invoiceId ?? null
      jobDate = job.date
    }

    // An add-on on a clean that is already on an unsent invoice is added to
    // that invoice (Josh's rule 15: an unsent invoice is updated). It used to
    // be left off: the draft did not change, the clean was already billed so no
    // candidate offered the add-on, and the cleaner was paid for work the
    // client was never charged for (audit #3). One transaction, so the add-on
    // and its line exist together or not at all.
    const addOnService = await prisma.$transaction(async (tx) => {
      const created = await tx.addOnService.create({
      data: {
        jobId: jobId || null,
        scheduleId: scheduleId || null,
        description,
        clientRate,
        subcontractorRate,
        frequency: isRecurring ? frequency : null,
        isRecurring,
        outsourcedVendor: outsourcedVendor || null,
        vendorId: vendorId || null,
        subcontractorId: subcontractorId || null,
        dayOfWeek: dayOfWeek ?? null,
      },
      include: {
        schedule: {
          include: {
            location: {
              include: {
                client: true,
              },
            },
          },
        },
        job: {
          include: {
            location: {
              include: {
                client: true,
              },
            },
          },
        },
      },
    })
      if (draftInvoiceId && !isRecurring) {
        await tx.invoiceLineItem.create({
          data: {
            invoiceId: draftInvoiceId,
            jobId: jobId ?? null,
            addOnServiceId: created.id,
            description,
            amount: clientRate,
            serviceDate: jobDate ?? new Date(),
          },
        })
        const lines = await tx.invoiceLineItem.findMany({ where: { invoiceId: draftInvoiceId }, select: { amount: true } })
        await tx.invoice.update({
          where: { id: draftInvoiceId },
          data: { totalAmount: lines.reduce((sum, line) => sum + line.amount, 0) },
        })
      }
      return created
    })

    // Revalidate related pages
    revalidateJobPages()
    const clientId = addOnService.schedule?.location.client.id || addOnService.job?.location.client.id
    if (clientId) {
      revalidateClientPages(clientId)
      revalidateInvoicePages(clientId)
    }

    // Trigger cascading updates
    await cascadeAddOnUpdate(addOnService.id, 'create', addOnService.jobId || null)

    return NextResponse.json(addOnService)
  } catch (error) {
    logger.error('Error creating add-on service:', error)
    return NextResponse.json(
      { error: 'Failed to create add-on service' },
      { status: 500 }
    )
  }
}

export async function GET(request: Request) {
  try {
    await requireAuth()
    const { searchParams } = new URL(request.url)
    const scheduleId = searchParams.get('scheduleId')

    if (scheduleId) {
      // Get recurring add-ons for a specific schedule
      const addOns = await prisma.addOnService.findMany({
        where: {
          scheduleId,
          isRecurring: true,
        },
        orderBy: { createdAt: 'desc' },
      })
      return NextResponse.json(addOns)
    }

    // Get all add-ons
    const addOns = await prisma.addOnService.findMany({
      include: {
        schedule: {
          include: {
            location: {
              include: {
                client: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    return NextResponse.json(addOns)
  } catch (error) {
    logger.error('Error fetching add-ons:', error)
    return NextResponse.json(
      { error: 'Failed to fetch add-ons' },
      { status: 500 }
    )
  }
}
