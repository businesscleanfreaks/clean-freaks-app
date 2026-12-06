import { NextResponse } from 'next/server'
import { prisma } from '@/lib/db'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { requireAuth } from '@/lib/auth'
import { handleApiError } from '@/lib/api-error-handler'
import { markInvoicePaidSchema, formatZodErrors } from '@/lib/validations'
import { markInvoicePaid } from '@/lib/mark-invoice-paid'
import { unmarkInvoicePaid } from '@/lib/unmark-invoice-paid'

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try {
    await requireAuth()

    const resolvedParams = await Promise.resolve(params)
    const body = await request.json()
    
    // Validate input using Zod schema
    const validationResult = markInvoicePaidSchema.safeParse(body)
    if (!validationResult.success) {
      const errors = formatZodErrors(validationResult.error)
      return NextResponse.json(
        { error: errors[0] || 'Invalid payment data' },
        { status: 400 }
      )
    }
    
    const { paymentMethod, paymentNotes, recordingSettled } = validationResult.data

    // In a transaction so the invoice stays locked until the payment is saved.
    const result = await prisma.$transaction(tx => markInvoicePaid(tx, resolvedParams.id, {
      method: paymentMethod || 'MANUAL',
      notes: paymentNotes || 'Marked as paid manually',
      recordingSettled,
    }))

    if (result.status === 'NOT_FOUND') {
      return NextResponse.json(
        { error: 'Invoice not found' },
        { status: 404 }
      )
    }
    if (result.status === 'NOT_PAYABLE') {
      return NextResponse.json({ error: result.reason, code: 'INVOICE_NOT_PAYABLE' }, { status: 409 })
    }

    // Revalidate invoice pages
    revalidatePath('/invoices')
    revalidatePath(`/invoices/${resolvedParams.id}`)
    revalidatePath(`/view-invoice/[token]`)

    return NextResponse.json({
      success: true,
      message: 'Invoice marked as paid',
    })
  } catch (error) {
    logger.error('Error marking invoice as paid:', error)
    return handleApiError(error, 'Failed to mark invoice as paid')
  }
}

/**
 * Undo a mark-paid. Backs the ledger's "Undo" on the paid toast, so a misclick
 * costs one click rather than a trip through the invoice record.
 */
export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> | { id: string } }
) {
  try {
    await requireAuth()

    const resolvedParams = await Promise.resolve(params)
    const url = new URL(request.url)
    const to = url.searchParams.get('to') === 'DRAFT' ? 'DRAFT' : 'SENT'

    const result = await unmarkInvoicePaid(prisma, resolvedParams.id, to)

    if (result.status === 'NOT_FOUND') {
      return NextResponse.json({ error: 'Invoice not found' }, { status: 404 })
    }
    if (result.status === 'PAID_BY_PAYMENTS') {
      return NextResponse.json(
        { error: "This invoice is paid by a recorded payment. To undo it, remove that payment from the client's payments.", code: 'PAID_BY_PAYMENTS' },
        { status: 409 },
      )
    }

    revalidatePath('/invoices')
    revalidatePath(`/invoices/${resolvedParams.id}`)
    revalidatePath(`/view-invoice/[token]`)

    return NextResponse.json({
      success: true,
      reverted: result.status === 'REVERTED',
      status: result.status === 'REVERTED' ? result.to : undefined,
    })
  } catch (error) {
    logger.error('Error reverting mark-paid:', error)
    return handleApiError(error, 'Failed to undo mark as paid')
  }
}
