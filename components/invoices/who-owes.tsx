"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { ArrowLeft, Loader2 } from "lucide-react"
import type { ClientOwing } from "@/lib/client-payments"
import { RecordPaymentDialog } from "./record-payment-dialog"

/**
 * The "who owes us" list (checklist 6): every client with a sent invoice that
 * still owes money. Each client's amount is the sum of its unpaid invoices,
 * less what has been received on them.
 */

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" })
const shortDay = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) : "no due date"

export function WhoOwes() {
  const [data, setData] = useState<{ clients: ClientOwing[]; total: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const [payFor, setPayFor] = useState<{ clientId: string; invoiceId?: string } | null>(null)

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/client-payments/owed", { cache: "no-store" })
      if (!res.ok) throw new Error()
      setData(await res.json())
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }, [])
  useEffect(() => { load() }, [load])

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
      <Link href="/invoices" className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-stone-500 hover:text-stone-700">
        <ArrowLeft className="h-3.5 w-3.5" /> Invoices
      </Link>
      <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-extrabold tracking-tight text-stone-900">Who owes us</h1>
          <p className="mt-1 text-[13px] text-stone-500">Sent invoices that still owe money, less what has been received on them.</p>
        </div>
        {data && data.clients.length > 0 && (
          <div className="text-right">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-stone-400">Owed in total</div>
            <div className="text-[22px] font-extrabold tabular-nums text-stone-900">{usd(data.total)}</div>
          </div>
        )}
      </div>

      {failed && (
        <div className="mt-5 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-[13px] text-rose-800">
          The list did not load. Reload the page to try again.
        </div>
      )}
      {!data && !failed && <div className="mt-10 flex justify-center text-stone-400"><Loader2 className="h-5 w-5 animate-spin" /></div>}
      {data && data.clients.length === 0 && (
        <div className="mt-6 rounded-xl border border-stone-200 bg-white px-4 py-8 text-center text-[13.5px] text-stone-500">
          Nobody owes anything on a sent invoice right now.
        </div>
      )}

      <div className="mt-5 space-y-3">
        {data?.clients.map(c => (
          <div key={c.clientId} className="rounded-xl border border-stone-200 bg-white">
            <div className="flex flex-wrap items-center gap-3 px-4 py-3">
              <Link href={`/clients/${c.clientId}`} className="min-w-0 flex-1 truncate text-[14.5px] font-bold text-stone-900 hover:underline">{c.clientName}</Link>
              <span className="text-[15px] font-extrabold tabular-nums text-stone-900">{usd(c.owed)}</span>
              <button
                type="button"
                onClick={() => setPayFor({ clientId: c.clientId })}
                className="rounded-md bg-teal-700 px-3 py-1.5 text-[12.5px] font-semibold text-white hover:bg-teal-800"
              >
                Record payment
              </button>
            </div>
            <div className="divide-y divide-stone-100 border-t border-stone-100">
              {c.invoices.map(i => (
                <div key={i.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[12.5px]">
                  <Link href={`/invoices/${i.id}`} className="font-semibold text-stone-700 hover:underline">#{i.invoiceNumber}</Link>
                  <span className={i.daysLate > 0 ? "font-semibold text-rose-700" : "text-stone-500"}>
                    due {shortDay(i.dateDue)}{i.daysLate > 0 ? `, ${i.daysLate} day${i.daysLate === 1 ? "" : "s"} late` : ""}
                  </span>
                  {i.paid > 0 && <span className="text-stone-500">{usd(i.paid)} of {usd(i.total)} received</span>}
                  <span className="ml-auto font-bold tabular-nums text-stone-800">{usd(i.owed)}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <RecordPaymentDialog
        open={!!payFor}
        clientId={payFor?.clientId}
        invoiceId={payFor?.invoiceId}
        onClose={() => setPayFor(null)}
        onRecorded={load}
      />
    </div>
  )
}
