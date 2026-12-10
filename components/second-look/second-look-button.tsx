"use client"

import { useState } from "react"
import Link from "next/link"
import useSWR from "swr"
import { Eye, Loader2 } from "lucide-react"
import { fetcher } from "@/lib/fetcher"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { SecondLookItem } from "@/lib/second-look"

const dayLabel = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })

/**
 * "Second look (N)": the month's past visits worth checking before invoicing
 * or paying cleaners (week 3 item 6). Each row opens the visit on the calendar.
 */
export function SecondLookButton({ month, purpose }: { month: string; purpose: "invoicing" | "paying" }) {
  const [open, setOpen] = useState(false)
  const { data, isLoading } = useSWR<{ items: SecondLookItem[] }>(`/api/second-look?month=${month}`, fetcher)
  const items = data?.items ?? []
  const monthLabel = new Date(`${month}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={`Visits in ${monthLabel} to check before ${purpose === "invoicing" ? "sending invoices" : "paying cleaners"}`}
        className="inline-flex h-11 items-center gap-1.5 rounded-lg border border-[var(--cf-rule,#e4e7ec)] bg-white px-3 text-[12.5px] font-bold text-stone-700 shadow-sm hover:bg-stone-50"
      >
        <Eye size={15} /> Second look
        {items.length > 0 && (
          <span className="rounded-full bg-amber-100 px-1.5 text-[11px] font-extrabold text-amber-800">{items.length}</span>
        )}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[620px]">
          <DialogTitle>Second look: {monthLabel}</DialogTitle>
          <DialogDescription>
            Visits so far this month that were skipped, covered, changed by hand, or priced differently.
            Check them before {purpose === "invoicing" ? "sending invoices" : "paying cleaners"}.
          </DialogDescription>
          {isLoading ? (
            <div className="flex items-center gap-2 py-6 text-sm text-stone-500"><Loader2 size={16} className="animate-spin" /> Loading...</div>
          ) : items.length === 0 ? (
            <p className="py-6 text-sm text-stone-600">Nothing to check: every visit so far ran as scheduled.</p>
          ) : (
            <ul className="divide-y divide-stone-100">
              {items.map((item) => (
                <li key={item.jobId} className="py-3">
                  <Link
                    href={`/calendar?month=${month}&jobId=${item.jobId}`}
                    className="block rounded-md px-2 py-1 hover:bg-stone-50"
                  >
                    <div className="flex items-baseline justify-between gap-3">
                      <span className="text-[13px] font-bold text-stone-900">
                        {item.clientName}{item.locationName && item.locationName !== item.clientName ? `, ${item.locationName}` : ""}
                      </span>
                      <span className="shrink-0 text-[12px] font-semibold text-stone-500">{dayLabel(item.date)}</span>
                    </div>
                    <div className="mt-0.5 text-[12px] text-stone-500">
                      {item.cleanerName ?? "No cleaner"}
                      {item.invoiced ? ", invoiced" : ""}
                      {item.cleanerPaid ? ", cleaner paid" : ""}
                    </div>
                    <ul className="mt-1 space-y-0.5">
                      {item.reasons.map((reason) => (
                        <li key={reason} className="text-[12.5px] font-medium text-amber-800">{reason}</li>
                      ))}
                    </ul>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}
