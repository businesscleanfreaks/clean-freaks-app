import { NextResponse } from 'next/server'
import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { PAYMENT_METHODS } from '@/lib/client-payments'
import { clientPayments, recordClientPayment, PaymentError } from '@/lib/client-payments-db'

export const dynamic = 'force-dynamic'

const recordSchema = z.object({
  clientId: z.string().uuid('Pick the client.'),
  amount: z.number().finite().positive('Enter the amount received.'),
  receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Pick the day it was received.'),
  method: z.enum(PAYMENT_METHODS, { errorMap: () => ({ message: 'Pick how it was paid.' }) }),
  reference: z.string().trim().max(200).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
  invoiceIds: z.array(z.string().uuid()).min(1, 'Pick the invoice this payment is for.'),
  // Only needed when the payment is less than the invoices: short paid, or a fee was taken out.
  shortfall: z.enum(['short', 'fee']).optional(),
})

function failure(error: unknown, fallback: string) {
  if (error instanceof PaymentError) {
    return NextResponse.json({ error: error.message, ...(error.needsChoice ? { code: 'CHOOSE_SHORT_OR_FEE' } : {}) }, { status: error.status })
  }
  if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  logger.error(`${fallback}:`, error)
  return NextResponse.json({ error: fallback }, { status: 500 })
}

/** Record a client payment and apply it to one or more of their invoices (lib/client-payments.ts). */
export async function POST(request: Request) {
  try {
    await requireAuth()
    const parsed = recordSchema.safeParse(await request.json())
    if (!parsed.success) return NextResponse.json({ error: parsed.error.errors[0].message }, { status: 400 })
    const result = await recordClientPayment(parsed.data)
    revalidatePath('/invoices')
    return NextResponse.json({ success: true, ...result }, { status: 201 })
  } catch (error) {
    return failure(error, 'Failed to record the payment')
  }
}

/** A client's payments, newest first: GET /api/client-payments?clientId= */
export async function GET(request: Request) {
  try {
    await requireAuth()
    const clientId = new URL(request.url).searchParams.get('clientId')
    if (!clientId) return NextResponse.json({ error: 'clientId is required' }, { status: 400 })
    return NextResponse.json({ payments: await clientPayments(clientId) }, { headers: { 'Cache-Control': 'private, no-store' } })
  } catch (error) {
    return failure(error, 'Failed to load payments')
  }
}
