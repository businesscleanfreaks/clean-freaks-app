"use client"

import { useState } from "react"
import useSWR from "swr"
import { methodLabel } from "@/lib/client-payments"
import { money, shortDay } from "@/lib/client-profile"
import { showApiError, showSuccess } from "@/lib/toast"
import { RecordPaymentDialog } from "@/components/invoices/record-payment-dialog"
import { C } from "./ui"

/**
 * The client's payments (business rule 23): each real payment, how it was
 * paid, its reference, and which invoices it went to. A payment recorded by
 * mistake is removed here, and the invoices it had finished owe again.
 */

interface PaymentRow {
  id: string
  amount: number
  fee: number
  receivedAt: string
  method: string
  reference: string | null
  notes: string | null
  source: string
  applications: { invoiceId: string; invoiceNumber: string; amount: number; fee: number }[]
}

const fetcher = (url: string) => fetch(url).then(r => (r.ok ? r.json() : Promise.reject(new Error("failed"))))

export function ClientPayments({ clientId, onChanged }: { clientId: string; onChanged: () => void }) {
  const { data, mutate } = useSWR<{ payments: PaymentRow[] }>(`/api/client-payments?clientId=${clientId}`, fetcher)
  const [recording, setRecording] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const payments = data?.payments ?? []

  const changed = () => { mutate(); onChanged() }

  const remove = async (id: string) => {
    setBusy(id)
    try {
      const res = await fetch(`/api/client-payments/${id}`, { method: "DELETE" })
      if (!res.ok) { await showApiError(res, "Couldn't remove the payment"); return }
      showSuccess("Payment removed")
      setConfirming(null)
      changed()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 10, padding: "0 2px", marginBottom: 10 }}>
        <span style={{ fontSize: 15, fontWeight: 800, letterSpacing: "-0.01em" }}>Payments</span>
        <button type="button" className="cfp-link" style={{ fontSize: 12.5 }} onClick={() => setRecording(true)}>Record a Payment</button>
      </div>
      <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 14, overflow: "hidden" }}>
        {payments.map((p, i) => (
          <div key={p.id} style={{ padding: "12px 20px", borderTop: i === 0 ? "none" : `1px solid ${C.hair}` }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 12, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, fontWeight: 800, fontVariantNumeric: "tabular-nums" }}>{money(p.amount)}</span>
              <span style={{ fontSize: 12.5, color: C.sub }}>
                {shortDay(p.receivedAt)}, {methodLabel(p.method)}{p.reference ? `, ref ${p.reference}` : ""}
              </span>
              {p.fee > 0 && (
                <span style={{ fontSize: 10.5, fontWeight: 800, padding: "2px 8px", borderRadius: 6, background: C.amberBg, color: C.amber }}>
                  {money(p.fee)} fee
                </span>
              )}
              <span style={{ marginLeft: "auto" }}>
                {confirming === p.id ? (
                  <span style={{ display: "inline-flex", gap: 10, alignItems: "center", fontSize: 12 }}>
                    <span style={{ color: C.sub }}>Remove it? Its invoices will owe again.</span>
                    <button type="button" className="cfp-link" style={{ color: "#b4413a" }} disabled={busy === p.id} onClick={() => remove(p.id)}>
                      {busy === p.id ? "Removing…" : "Yes, remove"}
                    </button>
                    <button type="button" className="cfp-link" onClick={() => setConfirming(null)}>Keep</button>
                  </span>
                ) : (
                  <button type="button" className="cfp-link" style={{ fontSize: 11.5 }} onClick={() => setConfirming(p.id)}>Remove</button>
                )}
              </span>
            </div>
            <div style={{ fontSize: 12, color: C.muted, marginTop: 3 }}>
              {p.applications.map(a => `#${a.invoiceNumber}: ${money(a.amount)}${a.fee > 0 ? ` + ${money(a.fee)} fee` : ""}`).join(", ")}
              {p.notes ? `. ${p.notes}` : ""}
            </div>
          </div>
        ))}
        {data && payments.length === 0 && (
          <div style={{ fontSize: 12.5, color: C.muted, padding: "16px 20px" }}>No payments recorded yet.</div>
        )}
      </div>
      <RecordPaymentDialog open={recording} clientId={clientId} onClose={() => setRecording(false)} onRecorded={changed} />
    </div>
  )
}
