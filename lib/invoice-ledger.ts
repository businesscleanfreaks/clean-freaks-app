import { formatBusinessDate } from "./business-time"
import { methodLabel } from "./client-payments"
/**
 * Invoice ledger — the status vocabulary and grouping the Invoices page uses.
 *
 * The design's statuses are DERIVED from the stored `status` plus dates, rather
 * than being a new stored column:
 *
 *   To send      DRAFT with no scheduled send
 *   Scheduled    DRAFT with a scheduledSendAt (cancelable)
 *   Sent: Unpaid SENT and not yet past due
 *   Payment late SENT and past its due date
 *   Sent: Paid   PAID
 *
 * Two further states are NOT tabs — the design fixes the tab list at six:
 *   Clearing     a sub-state of "Sent: Unpaid" (ACH/check in flight). The row
 *                still files under Sent: Unpaid; only the pill changes to
 *                "Clearing ~Jul 8".
 *   Track only   a per-CLIENT billing preference (we never email them; we just
 *                track what's owed). Surfaces as row subtext, not a status.
 */

/** ACH and checks take 5-7 days to land; we show the far end of that window. */
export const CLEARING_DAYS = 7

export type LedgerStatus =
  | "To send"
  | "Scheduled"
  | "Sent: Unpaid"
  | "Payment late"
  | "Sent: Paid"
  | "Billed externally"

export type LedgerTab = "All" | LedgerStatus

export const LEDGER_TABS: LedgerTab[] = [
  "All",
  "To send",
  "Scheduled",
  "Sent: Unpaid",
  "Sent: Paid",
  "Payment late",
  // Josh 2026-08-25: work billed by hand outside the app needs somewhere to be
  // looked up later, or there is no way to check what was already sent.
  "Billed externally",
]

export type InvoiceKind = "Flat rate" | "Per clean" | "One-off"

export interface LedgerSource {
  id: string
  invoiceNumber: string
  /** Lets a row deep-link into the client's billing history. */
  clientId?: string | null
  clientName: string
  /** Stored status: DRAFT | SENT | PAID */
  status: string
  totalAmount: number
  dateDue: string | null
  datePaid: string | null
  scheduledSendAt: string | null
  /** Client billingType: FLAT_RATE | PER_CLEAN */
  billingType: string | null
  /**
   * True when every line item on this invoice comes from a one-off job (no
   * schedule). NOTE: `Invoice.billingPeriodStart` is NOT a usable signal here —
   * it exists on the model but is never populated by the invoice-create route
   * (verified: 0 of 11 live invoices have it), so keying off it labelled every
   * invoice "One-off".
   */
  isOneOff: boolean
  paymentMethod: string | null
  paymentReference: string | null
  /** Set when an ACH/check payment is in flight. */
  clearingSince: string | null
  /** Client billingDelivery === 'TRACK_ONLY' — we never email this client. */
  trackOnly: boolean
  /**
   * Set when this month was invoiced by hand outside the app (QuickBooks, an
   * emailed PDF, whatever). The invoice stays on the books as the record of
   * what was billed, but drops out of the send queue.
   */
  externallyBilledAt?: string | null
  /** Free text: where it was sent, a reference number, who did it. */
  externallyBilledNote?: string | null
  /** Money and fees from recorded payments so far (lib/client-payments.ts). */
  appliedAmount?: number
}

export interface LedgerRow extends LedgerSource {
  /** Which TAB this row files under. Clearing rows still file as Sent: Unpaid. */
  ledgerStatus: LedgerStatus
  /** What the pill actually reads, e.g. "Clearing ~Jul 8" or "12d late". */
  statusLabel: string
  /** True while an ACH/check payment is in flight. */
  clearing: boolean
  kind: InvoiceKind
  /** Days past the due date; 0 unless Payment late. */
  daysLate: number
  /** Small grey line under the client name, e.g. "Scheduled to send on Aug 14". */
  subtext: string | null
  /** Needs sending today or sooner — drives the red "!" badge. */
  urgent: boolean
  /** Received so far on a sent invoice (the whole total once paid). */
  paid: number
  /** Still owed on a sent invoice; 0 for drafts and paid invoices. */
  owed: number
}

const DAY_MS = 86_400_000
const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" })

function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / DAY_MS)
}

/**
 * A real moment, shown as a day in the business's timezone.
 *
 * These are timestamps the app recorded (when it was scheduled to send, when it
 * was marked billed externally, when clearing is expected), not service days.
 * With no timezone this rendered in whatever zone the code happened to run in ·
 * UTC on the server and the viewer's own zone in the browser · so the same
 * record could show two different days depending on where it was drawn.
 */
const shortDate = (iso: string) =>
  formatBusinessDate(iso, { month: "short", day: "numeric" }) ?? ""

export function deriveLedgerStatus(inv: LedgerSource, now: Date): LedgerStatus {
  if (inv.status === "PAID") return "Sent: Paid"
  // Billed by hand outside the app: nothing left for the VA to send, but it is
  // deliberately NOT "Paid" — being invoiced is not the same as being paid.
  if (inv.externallyBilledAt) return "Billed externally"
  if (inv.status === "SENT") {
    if (inv.dateDue && new Date(inv.dateDue) < now) return "Payment late"
    return "Sent: Unpaid"
  }
  // DRAFT (or anything unexpected) — scheduled sends are held separately so the
  // "To send" queue only holds work the VA still has to action.
  if (inv.scheduledSendAt) return "Scheduled"
  return "To send"
}

export function deriveKind(inv: LedgerSource): InvoiceKind {
  if (inv.isOneOff) return "One-off"
  return inv.billingType === "FLAT_RATE" ? "Flat rate" : "Per clean"
}

function deriveSubtext(inv: LedgerSource, status: LedgerStatus): string | null {
  // Track-only clients never receive an email, so say so before anything else.
  if (inv.trackOnly && status !== "Sent: Paid") return "Track only, client pays on their own"
  if (status === "Scheduled" && inv.scheduledSendAt) {
    return `Scheduled to send on ${shortDate(inv.scheduledSendAt)}`
  }
  if (status === "Billed externally" && inv.externallyBilledAt) {
    const when = shortDate(inv.externallyBilledAt)
    return inv.externallyBilledNote
      ? `Billed outside the app on ${when}, ${inv.externallyBilledNote}`
      : `Billed outside the app on ${when}`
  }
  if (status === "Sent: Paid" && inv.paymentMethod) {
    const method = methodLabel(inv.paymentMethod)
    // Copy rule: "·" separators, never em dashes.
    return inv.paymentReference
      ? `Paid via ${method}, from “${inv.paymentReference}”`
      : `Paid via ${method}`
  }
  return null
}

export function toLedgerRow(inv: LedgerSource, now: Date = new Date()): LedgerRow {
  const ledgerStatus = deriveLedgerStatus(inv, now)
  const daysLate =
    ledgerStatus === "Payment late" && inv.dateDue ? Math.max(0, daysBetween(new Date(inv.dateDue), now)) : 0

  // Clearing only applies while money is genuinely in flight — never on a paid
  // invoice, and never on one that was still a draft.
  const clearing =
    !!inv.clearingSince && (ledgerStatus === "Sent: Unpaid" || ledgerStatus === "Payment late")

  // What recorded payments have covered so far. A sent invoice with part of
  // it paid still files under unpaid (or late), and says what is left.
  const isOpen = ledgerStatus === "Sent: Unpaid" || ledgerStatus === "Payment late"
  const applied = Math.max(0, inv.appliedAmount ?? 0)
  const owed = isOpen ? Math.max(0, Math.round((inv.totalAmount - applied) * 100) / 100) : 0
  const paid = ledgerStatus === "Sent: Paid" ? inv.totalAmount : isOpen ? Math.round((inv.totalAmount - owed) * 100) / 100 : 0
  const partlyPaid = isOpen && paid > 0 && owed > 0

  let statusLabel: string = ledgerStatus
  if (partlyPaid) {
    statusLabel = ledgerStatus === "Payment late" ? `Partly paid, ${daysLate}d late` : "Partly paid"
  } else if (clearing) {
    const expected = new Date(new Date(inv.clearingSince as string).getTime() + CLEARING_DAYS * DAY_MS)
    statusLabel = `Clearing ~${shortDate(expected.toISOString())}`
  } else if (ledgerStatus === "Payment late") {
    statusLabel = `${daysLate}d late`
  }

  return {
    ...inv,
    ledgerStatus,
    statusLabel,
    clearing,
    kind: deriveKind(inv),
    daysLate,
    subtext: partlyPaid ? `${usd(paid)} received, ${usd(owed)} still owed` : deriveSubtext(inv, ledgerStatus),
    paid,
    owed,
    // Due today or already past — the small red "!" next to Review.
    urgent: ledgerStatus === "To send" && !!inv.dateDue && new Date(inv.dateDue) <= now,
  }
}

/** Ledger opens sorted alphabetically by client (design requirement). */
export function sortRows(rows: LedgerRow[]): LedgerRow[] {
  return [...rows].sort((a, b) => a.clientName.localeCompare(b.clientName))
}

export function filterByTab(rows: LedgerRow[], tab: LedgerTab): LedgerRow[] {
  return tab === "All" ? rows : rows.filter(r => r.ledgerStatus === tab)
}

/** Tab counts. The design shows a name and a count only — never money. */
export function tabCounts(rows: LedgerRow[]): Record<LedgerTab, number> {
  const counts = Object.fromEntries(LEDGER_TABS.map(t => [t, 0])) as Record<LedgerTab, number>
  counts.All = rows.length
  for (const row of rows) counts[row.ledgerStatus] += 1
  return counts
}

export interface LateClient {
  clientName: string
  amount: number
  daysLate: number
}

export interface LedgerStats {
  collected: number
  billed: number
  outstanding: number
  unpaidCount: number
  lateTotal: number
  lateClientCount: number
  /** Most overdue client, shown on the Late payments card. */
  worstOffender: LateClient | null
}

export function computeStats(rows: LedgerRow[]): LedgerStats {
  // Money actually in: paid invoices, plus what has arrived on partly paid ones.
  const collected = rows.reduce((s, r) => s + r.paid, 0)
  const unpaid = rows.filter(r => r.ledgerStatus === "Sent: Unpaid" || r.ledgerStatus === "Payment late")
  // Billed means sent to the client: a draft still to send is not, nor one
  // billed outside the app (its money is not tracked here). Josh's finding #4:
  // a $2,050 test draft read "$0.00 of $2,050.00 billed".
  const billed = rows
    .filter(r => r.ledgerStatus === "Sent: Unpaid" || r.ledgerStatus === "Payment late" || r.ledgerStatus === "Sent: Paid")
    .reduce((s, r) => s + r.totalAmount, 0)
  const late = rows.filter(r => r.ledgerStatus === "Payment late")
  const sortedLate = [...late].sort((a, b) => b.daysLate - a.daysLate)

  return {
    collected,
    billed,
    outstanding: unpaid.reduce((s, r) => s + r.owed, 0),
    unpaidCount: unpaid.length,
    lateTotal: late.reduce((s, r) => s + r.owed, 0),
    lateClientCount: new Set(late.map(r => r.clientName)).size,
    worstOffender: sortedLate[0]
      ? { clientName: sortedLate[0].clientName, amount: sortedLate[0].owed, daysLate: sortedLate[0].daysLate }
      : null,
  }
}
