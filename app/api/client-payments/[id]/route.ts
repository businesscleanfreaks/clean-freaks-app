import { NextResponse } from 'next/server'
import { revalidatePath } from 'next/cache'
import { requireAuth } from '@/lib/auth'
import { logger } from '@/lib/logger'
import { removeClientPayment, PaymentError } from '@/lib/client-payments-db'

export const dynamic = 'force-dynamic'

/** Remove a payment recorded by mistake; invoices it had finished go back to sent. */
export async function DELETE(_request: Request, { params }: { params: { id: string } }) {
  try {
    await requireAuth()
    const result = await removeClientPayment(params.id)
    revalidatePath('/invoices')
    return NextResponse.json({ success: true, ...result })
  } catch (error) {
    if (error instanceof PaymentError) return NextResponse.json({ error: error.message }, { status: error.status })
    if (error instanceof Error && error.message === 'Unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    logger.error('Failed to remove the payment:', error)
    return NextResponse.json({ error: 'Failed to remove the payment' }, { status: 500 })
  }
}
