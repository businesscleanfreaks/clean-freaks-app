import { formatCurrency } from "@/lib/utils"
import { showApiError, showError } from "@/lib/toast"
import { resolveTemplate, DEFAULT_SUBJECT, DEFAULT_MESSAGE } from "@/lib/invoice-template"
import { dueDateLabel } from "@/lib/payment-terms"
import { formatMonthLabel, type WorkspaceInvoice } from "./use-workspace"

/** Create the invoice from a candidate if it doesn't exist yet (preview → finalize). */
export async function ensureInvoiceId(inv: WorkspaceInvoice, period?: string): Promise<string | null> {
  if (inv.existingInvoiceId) return inv.existingInvoiceId
  if (!inv.jobIds || inv.jobIds.length === 0) {
    showError(`${inv.clientName}: no billable cleans to invoice this month.`)
    return null
  }
  const res = await fetch("/api/invoices", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: inv.clientId,
      jobIds: inv.jobIds,
      // Lets the server gate on unapproved adjustments and fold approved ones
      // into the invoice, using DB amounts rather than anything sent from here.
      candidateId: inv.candidateId,
      // A visit's own day for a client invoiced after each clean, else the month.
      period: inv.period ?? period,
      previewOnly: true,
      showPaymentOptions: true,
      lineItems: (inv.lineItems || []).map((li) => ({
        description: li.description,
        amount: li.quantity * li.price,
        jobId: li.jobId || null,
        addOnServiceId: li.sourceType === "ADD_ON" ? li.sourceId || null : null,
        serviceDate: new Date().toISOString(),
      })),
    }),
  })
  if (res.status === 409) {
    const body = await res.json().catch(() => null)
    if (body?.existingInvoice?.id) return body.existingInvoice.id
    if (body?.code === "ADJUSTMENTS_UNAPPROVED") {
      showError(`${inv.clientName}: ${body.error}`)
      return null
    }
  }
  if (!res.ok) { await showApiError(res, `Failed to create invoice for ${inv.clientName}`); return null }
  const created = await res.json()

  // The invoice was created with previewOnly, so it is VOID until this
  // finalize turns it into a DRAFT. The response used to be discarded · on a
  // failure the id was handed back anyway and the caller went on to email a
  // void invoice. The server now refuses that too, but the honest place to
  // stop is here, where we still know what went wrong.
  const finalized = await fetch(`/api/invoices/${created.id}/finalize`, { method: "POST" })
  if (!finalized.ok) {
    await showApiError(finalized, `Failed to finalize the invoice for ${inv.clientName}`)
    return null
  }
  return created.id as string
}

export interface InvoiceMismatchFinding { code: string; message: string }
export interface SendInvoiceResult {
  ok: boolean
  warning?: string
  error?: string
  mismatch?: boolean
  findings?: InvoiceMismatchFinding[]
  /** Set when the email went to the practice inbox instead of the client. */
  practiceAddress?: string
}

/** Generate (host) the PDF, then send the invoice email. */
export async function sendInvoiceEmail(
  invoiceId: string,
  payload: { to: string[]; cc?: string | string[]; subject: string; message: string; isTest: boolean; showPaymentOptions?: boolean; confirmMismatch?: boolean },
): Promise<SendInvoiceResult> {
  await fetch(`/api/invoices/${invoiceId}/generate-pdf`, { method: "POST" })
  const res = await fetch(`/api/invoices/${invoiceId}/send-email`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, showPaymentOptions: payload.showPaymentOptions ?? true }),
  })
  const data = await res.json().catch(() => ({}))
  // The pre-invoice guard returns 409 when the invoice no longer matches the
  // schedule; surface the findings so the caller can confirm-and-resend.
  if (res.status === 409 && data?.code === "INVOICE_MISMATCH") {
    return { ok: false, mismatch: true, findings: data.findings ?? [], error: data?.error }
  }
  if (!res.ok) return { ok: false, error: data?.error || "Send failed" }
  // A held send reports ok, so the outcome decides what the UI says. Without
  // this a send that never left could still be announced as delivered, which
  // is the same lie the SENT stamp used to tell.
  const heldWarning = data?.outcome === "HELD" ? "SENDING_DISABLED" : undefined
  return {
    ok: true,
    warning: data?.warning || heldWarning || data?.safetyMode,
    practiceAddress: data?.isTest ? data?.testEmail : undefined,
  }
}

export interface BatchResult { sent: number; skipped: number; failed: number; needsReview: number }

/**
 * Sequentially send every supplied (verified) invoice: resolve recipients from
 * each client + the workspace template, create the invoice if needed, then email
 * it. Reports progress as it goes; never claims more sent than actually went.
 */
export async function runBatchSend(
  invoices: WorkspaceInvoice[],
  month: string,
  onProgress: (done: number, total: number) => void,
): Promise<BatchResult> {
  const tpl = await fetch("/api/settings/email-template")
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null)
  const subjectTpl: string = tpl?.subject || DEFAULT_SUBJECT
  const messageTpl: string = tpl?.message || DEFAULT_MESSAGE

  const monthLabel = formatMonthLabel(month)

  const result: BatchResult = { sent: 0, skipped: 0, failed: 0, needsReview: 0 }

  for (let i = 0; i < invoices.length; i++) {
    onProgress(i, invoices.length)
    const inv = invoices[i]
    try {
      const client = await fetch(`/api/clients/${inv.clientId}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
      const to = [client?.invoicingEmail || client?.communicationEmail].filter(Boolean) as string[]
      if (to.length === 0) { result.skipped++; continue }

      const invoiceId = await ensureInvoiceId(inv, month)
      if (!invoiceId) { result.failed++; continue }

      // Each invoice's OWN due date, from the terms that client is on. This
      // used to be one date for the whole batch, computed as the 10th of the
      // month being BILLED · so an August invoice sent in September told the
      // client payment was due on a day three weeks past, and told every
      // client the same thing whatever terms they were on.
      const saved = await fetch(`/api/invoices/${invoiceId}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null)

      const vars = {
        client: inv.clientName,
        month: monthLabel,
        monthShort: monthLabel,
        total: formatCurrency(inv.total),
        // Empty rather than invented: a wrong due date on a client's invoice
        // is worse than a sentence that does not name one.
        dueDate: dueDateLabel(saved?.dateDue) ?? "",
      }

      const r = await sendInvoiceEmail(invoiceId, {
        to,
        cc: client?.invoicingCcEmail || undefined,
        subject: resolveTemplate(subjectTpl, vars),
        message: resolveTemplate(messageTpl, vars),
        isTest: false,
      })
      if (r.ok) result.sent++
      else if (r.mismatch) result.needsReview++ // doesn't match schedule — leave for per-invoice review
      else result.failed++
    } catch {
      result.failed++
    }
  }
  onProgress(invoices.length, invoices.length)
  return result
}
