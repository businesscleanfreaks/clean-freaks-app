export type InvoiceStatusLike = string | null | undefined

export type InvoiceLineItemLike = {
  invoice?: {
    status?: InvoiceStatusLike
  } | null
} | null | undefined

export function isFinalInvoiceStatus(status: InvoiceStatusLike): boolean {
  return status === 'SENT' || status === 'PAID'
}

export function isPaidInvoiceStatus(status: InvoiceStatusLike): boolean {
  return status === 'PAID'
}

export function isDraftInvoiceStatus(status: InvoiceStatusLike): boolean {
  return status === 'DRAFT'
}

export function hasFinalInvoice(lineItems: InvoiceLineItemLike[] | null | undefined): boolean {
  return (lineItems || []).some((item) => isFinalInvoiceStatus(item?.invoice?.status))
}

export function hasPaidInvoice(lineItems: InvoiceLineItemLike[] | null | undefined): boolean {
  return (lineItems || []).some((item) => isPaidInvoiceStatus(item?.invoice?.status))
}

export function hasDraftInvoice(lineItems: InvoiceLineItemLike[] | null | undefined): boolean {
  return (lineItems || []).some((item) => isDraftInvoiceStatus(item?.invoice?.status))
}

/**
 * Sent and not yet paid: money the client owes on an invoice they have.
 * OVERDUE is a sent invoice past its due date.
 */
export function isOpenInvoiceStatus(status: InvoiceStatusLike): boolean {
  return status === 'SENT' || status === 'OVERDUE'
}

/**
 * Why an invoice may not be deleted, or null when it may.
 *
 * Only a draft, or a preview that was never finalized (stored as VOID), can
 * go. A sent invoice is a record of what the client was billed: Josh's rule
 * 16 keeps it in the history even when it is replaced. Deleting one also put
 * its cleans back up for billing, so the same work could be invoiced twice.
 * A sent invoice can still be edited and sent again.
 */
export function invoiceDeleteRefusal(status: InvoiceStatusLike): string | null {
  if (status === 'DRAFT' || status === 'VOID') return null
  if (status === 'PAID') {
    return 'This invoice has been paid, so it stays on record. If it was marked paid by mistake, undo the payment, then edit the invoice and send it again.'
  }
  return 'This invoice has been sent, so it stays on record. To correct it, edit its lines and send it again.'
}

/**
 * Why an invoice may not be marked paid, or null when it may.
 *
 * A client pays an invoice they were sent. A preview (VOID) never went
 * anywhere, and Payables' "Mark client paid" was marking those PAID along with
 * the real invoice. A draft has not been sent either; the one exception is an
 * invoice recorded as already settled when it is created, which says so with
 * `recordingSettled`.
 */
export function invoicePaidRefusal(
  status: InvoiceStatusLike,
  opts: { recordingSettled?: boolean } = {},
): string | null {
  if (status === 'VOID') return 'This is an unsent preview, not an invoice, so it cannot be marked paid.'
  if (status === 'DRAFT' && !opts.recordingSettled) {
    return 'This invoice has not been sent yet, so it cannot be marked paid. Send it or mark it sent first.'
  }
  return null
}
