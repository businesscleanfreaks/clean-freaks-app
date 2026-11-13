"use client"

import { useEffect, useMemo, useState } from "react"
import { createPortal } from "react-dom"
import { Loader2, X } from "lucide-react"
import { businessTodayKey } from "@/lib/business-time"
import { showError, showUndoToast } from "@/lib/toast"
import {
  PAYMENT_METHODS, PAYMENT_METHOD_LABELS, REFERENCE_LABELS, cents, planPayment,
  type ClientOwing, type PaymentMethod, type Shortfall,
} from "@/lib/client-payments"

/**
 * Record a client payment (checklist 6, business rules 23 and 24): one real
 * payment, applied to one or more of the client's sent invoices. When it is
 * less than they owe, the person says whether it was short paid or paid in
 * full with a fee taken out.
 */

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" })
const shortDay = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "no due date"

export function RecordPaymentDialog({
  open,
  clientId,
  invoiceId,
  onClose,
  onRecorded,
}: {
  open: boolean
  /** Start on this client; otherwise the dialog asks which client. */
  clientId?: string | null
  /** Start with only this invoice ticked. */
  invoiceId?: string | null
  onClose: () => void
  onRecorded: () => void
}) {
  const [clients, setClients] = useState<ClientOwing[] | null>(null)
  const [pickedClient, setPickedClient] = useState("")
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [amount, setAmount] = useState("")
  const [amountTouched, setAmountTouched] = useState(false)
  const [receivedOn, setReceivedOn] = useState(businessTodayKey())
  const [method, setMethod] = useState<PaymentMethod>("ZELLE")
  const [reference, setReference] = useState("")
  const [notes, setNotes] = useState("")
  const [shortfall, setShortfall] = useState<Shortfall | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setClients(null)
    setAmount(""); setAmountTouched(false); setReference(""); setNotes(""); setShortfall(null)
    setReceivedOn(businessTodayKey()); setMethod("ZELLE")
    fetch("/api/client-payments/owed", { cache: "no-store" })
      .then(r => (r.ok ? r.json() : Promise.reject()))
      .then((data: { clients: ClientOwing[] }) => {
        setClients(data.clients)
        const start = data.clients.find(c => c.clientId === clientId) ?? (data.clients.length === 1 ? data.clients[0] : null)
        setPickedClient(start?.clientId ?? "")
        const first = start?.invoices.find(i => i.id === invoiceId)
        setTicked(new Set(first ? [first.id] : start ? start.invoices.map(i => i.id) : []))
      })
      .catch(() => { setClients([]); showError("Couldn't load what clients owe.") })
  }, [open, clientId, invoiceId])

  const client = clients?.find(c => c.clientId === pickedClient) ?? null
  const selected = useMemo(() => (client?.invoices ?? []).filter(i => ticked.has(i.id)), [client, ticked])
  const selectedOwed = cents(selected.reduce((s, i) => s + i.owed, 0))

  // The amount follows the ticked invoices until someone types their own.
  useEffect(() => {
    if (!amountTouched) setAmount(selectedOwed > 0 ? selectedOwed.toFixed(2) : "")
  }, [selectedOwed, amountTouched])

  const received = Number(amount) || 0
  const less = received > 0 && received < selectedOwed
  const plan = selected.length > 0 && received > 0
    ? planPayment(received, selected.map(i => ({ id: i.id, invoiceNumber: i.invoiceNumber, total: i.total, applied: cents(i.total - i.owed), dateDue: i.dateDue, dateSent: null })), less ? shortfall ?? undefined : undefined)
    : null
  const problem = !client ? "Pick the client." : selected.length === 0 ? "Tick the invoice this payment is for." : !(received > 0) ? "Enter the amount received."
    : plan && !plan.ok && !plan.needsChoice ? plan.problem : less && !shortfall ? "Choose: short paid, or paid in full with a fee." : null

  const pickClient = (id: string) => {
    setPickedClient(id)
    const c = clients?.find(x => x.clientId === id)
    setTicked(new Set(c ? c.invoices.map(i => i.id) : []))
    setAmountTouched(false)
    setShortfall(null)
  }
  const toggle = (id: string) => setTicked(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  const save = async () => {
    if (problem || !client) { if (problem) showError(problem); return }
    setSaving(true)
    try {
      const res = await fetch("/api/client-payments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: client.clientId,
          amount: received,
          receivedOn,
          method,
          reference: reference.trim() || null,
          notes: notes.trim() || null,
          invoiceIds: selected.map(i => i.id),
          ...(less && shortfall ? { shortfall } : {}),
        }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) { showError(data?.error || "Couldn't record the payment."); return }
      const summary = data.fee > 0
        ? `${usd(received)} recorded, ${usd(data.fee)} fee noted`
        : data.stillOwed > 0 ? `${usd(received)} recorded, ${usd(data.stillOwed)} still owed` : `${usd(received)} recorded`
      onRecorded()
      onClose()
      showUndoToast(summary, async () => {
        await fetch(`/api/client-payments/${data.paymentId}`, { method: "DELETE" })
        onRecorded()
      })
    } catch {
      showError("Couldn't record the payment. Please try again.")
    } finally {
      setSaving(false)
    }
  }

  if (!open || typeof document === "undefined") return null
  const field = "mt-1 w-full rounded-md border border-stone-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-stone-400"
  const label = "text-[11px] font-semibold text-stone-500"

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div onClick={e => e.stopPropagation()} className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-[15px] font-semibold text-stone-900">Record a payment</h3>
          <button onClick={onClose} aria-label="Close" className="text-stone-400 hover:text-stone-600"><X size={16} /></button>
        </div>

        {clients === null ? (
          <div className="flex justify-center py-10 text-stone-400"><Loader2 className="h-5 w-5 animate-spin" /></div>
        ) : clients.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-stone-500">Nobody owes anything on a sent invoice right now.</p>
        ) : (
          <>
            <div>
              <label className={label}>Client</label>
              <select value={pickedClient} onChange={e => pickClient(e.target.value)} className={field}>
                <option value="">Pick the client…</option>
                {clients.map(c => <option key={c.clientId} value={c.clientId}>{c.clientName} (owes {usd(c.owed)})</option>)}
              </select>
            </div>

            {client && (
              <div className="mt-3">
                <span className={label}>Which invoices is it for?</span>
                <div className="mt-1 divide-y divide-stone-100 rounded-md border border-stone-200">
                  {client.invoices.map(i => (
                    <label key={i.id} className="flex cursor-pointer items-center gap-2.5 px-2.5 py-2 text-[13px]">
                      <input type="checkbox" checked={ticked.has(i.id)} onChange={() => toggle(i.id)} className="h-3.5 w-3.5 accent-teal-700" />
                      <span className="min-w-0 flex-1">
                        <span className="font-semibold text-stone-800">#{i.invoiceNumber}</span>
                        <span className="text-stone-500">, due {shortDay(i.dateDue)}{i.daysLate > 0 ? `, ${i.daysLate}d late` : ""}</span>
                        {i.paid > 0 && <span className="text-stone-500">, {usd(i.paid)} of {usd(i.total)} received</span>}
                      </span>
                      <span className="font-bold tabular-nums text-stone-900">{usd(i.owed)}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-3 grid grid-cols-2 gap-3">
              <div>
                <label className={label}>Amount received</label>
                <input type="text" inputMode="decimal" value={amount} placeholder="0.00"
                  onChange={e => { setAmountTouched(true); setAmount(e.target.value.replace(/[^0-9.]/g, "")) }} className={field} />
              </div>
              <div>
                <label className={label}>Received on</label>
                <input type="date" value={receivedOn} max={businessTodayKey()} onChange={e => setReceivedOn(e.target.value)} className={field} />
              </div>
              <div>
                <label className={label}>How it was paid</label>
                <select value={method} onChange={e => setMethod(e.target.value as PaymentMethod)} className={field}>
                  {PAYMENT_METHODS.map(m => <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>)}
                </select>
              </div>
              <div>
                <label className={label}>{REFERENCE_LABELS[method]} (optional)</label>
                <input value={reference} onChange={e => setReference(e.target.value)} className={field} />
              </div>
            </div>

            {less && (
              <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
                <p className="text-[12.5px] font-semibold text-amber-900">
                  That is {usd(cents(selectedOwed - received))} less than {selected.length === 1 ? "the invoice" : "these invoices"}. Which is it?
                </p>
                <div className="mt-2 flex gap-2">
                  {([
                    ["short", "Short paid", `${usd(cents(selectedOwed - received))} is still owed`],
                    ["fee", "Paid in full, the difference was a fee", `Invoice paid, ${usd(cents(selectedOwed - received))} noted as a fee`],
                  ] as const).map(([value, title, sub]) => (
                    <button key={value} type="button" onClick={() => setShortfall(value)}
                      className={`flex-1 rounded-lg border px-2.5 py-2 text-left ${shortfall === value ? "border-teal-700 bg-white" : "border-amber-200 bg-white/60"}`}>
                      <span className="block text-[12.5px] font-bold text-stone-900">{title}</span>
                      <span className="mt-0.5 block text-[11px] text-stone-500">{sub}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-3">
              <label className={label}>Note (optional)</label>
              <input value={notes} onChange={e => setNotes(e.target.value)} className={field} />
            </div>

            {plan?.ok && (
              <div className="mt-3 rounded-lg border border-teal-100 bg-teal-50/60 px-3 py-2 text-[12px] text-teal-900">
                {plan.applications.map(a => {
                  const inv = selected.find(i => i.id === a.invoiceId)
                  return (
                    <div key={a.invoiceId} className="flex justify-between gap-3">
                      <span>#{inv?.invoiceNumber}: {usd(a.amount)}{a.fee > 0 ? ` + ${usd(a.fee)} fee` : ""}</span>
                      <strong>{a.owedAfter > 0 ? `${usd(a.owedAfter)} still owed` : "Paid"}</strong>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="mt-4 flex items-center justify-end gap-2">
              {problem && <span className="mr-auto text-[12px] text-stone-500">{problem}</span>}
              <button onClick={onClose} className="rounded-md px-3 py-2 text-[13px] font-semibold text-stone-500 hover:text-stone-700">Cancel</button>
              <button onClick={save} disabled={saving || !!problem}
                className="rounded-md bg-teal-700 px-4 py-2 text-[13px] font-semibold text-white disabled:opacity-50">
                {saving ? "Recording…" : "Record payment"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
