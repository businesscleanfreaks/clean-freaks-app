"use client"

import { useEffect, useState } from "react"
import { createPortal } from "react-dom"
import { Pause, X } from "lucide-react"
import { showSuccess, showError, showApiError } from "@/lib/toast"
import { businessTodayKey } from "@/lib/business-time"
import {
  PauseTermsFields,
  initialPauseTerms,
  pauseTermsBody,
  pauseTermsProblem,
  type PauseTerms,
} from "../pause-terms-fields"

export interface PausableSchedule {
  id: string
  locationName: string
  cadence: string
  flatClient?: boolean
  flatCleaner?: boolean
}

/**
 * Add a break (dates) or an open-ended pause to a service (lib/pause.ts).
 * Visits in it are removed; visits before it, and skips and one-off changes
 * after it, are kept. An open-ended pause stays until a restart is set.
 */
export function PauseServiceModal({
  schedules,
  onClose,
  onDone,
}: {
  schedules: PausableSchedule[]
  onClose: () => void
  onDone: () => void
}) {
  const [mounted, setMounted] = useState(false)
  useEffect(() => setMounted(true), [])
  const [scheduleId, setScheduleId] = useState(schedules[0]?.id || "")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [name, setName] = useState("")
  const [indefinite, setIndefinite] = useState(false)
  const [terms, setTerms] = useState<PauseTerms>(initialPauseTerms(false))
  const [saving, setSaving] = useState(false)
  const today = businessTodayKey()
  const picked = schedules.find(s => s.id === scheduleId)
  const flatClient = !!picked?.flatClient
  const flatCleaner = !!picked?.flatCleaner

  const setOpenEnded = (value: boolean) => {
    setIndefinite(value)
    // The starting credit follows the kind: none for a break, the share after the start for a pause.
    setTerms(t => ({ ...t, credit: initialPauseTerms(value).credit }))
  }

  const apply = async () => {
    if (!scheduleId) { showError("Pick the service to pause."); return }
    if (!from) { showError("Pick the first day off."); return }
    if (!indefinite && !to) { showError("Pick the last day off, or make the pause open-ended."); return }
    const problem = pauseTermsProblem(terms, flatClient, flatCleaner)
    if (problem) { showError(problem); return }
    setSaving(true)
    try {
      const res = await fetch(`/api/schedules/${scheduleId}/pause`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pauseFrom: from,
          pauseTo: indefinite ? null : to,
          indefinite,
          breakName: name.trim() || undefined,
          ...pauseTermsBody(terms, flatClient, flatCleaner),
        }),
      })
      if (!res.ok) { await showApiError(res, "Couldn't pause the service"); return }
      showSuccess(indefinite ? "Service paused until you set a restart" : "Break added")
      onDone()
      onClose()
    } catch {
      showError("Couldn't pause the service. Please try again.")
    } finally {
      setSaving(false)
    }
  }

  if (!mounted) return null

  const input = "mt-1 w-full rounded-md border border-stone-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-stone-400"
  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-[15px] font-semibold text-stone-900">
            <Pause size={16} className="text-amber-600" /> Add a break
          </h3>
          <button onClick={onClose} className="text-stone-400 hover:text-stone-600"><X size={16} /></button>
        </div>
        <p className="text-[12px] text-stone-500">
          Visits in the break are removed. Visits before it stay, and skips and one-off changes after it are kept.
          {indefinite ? " An open-ended pause stays until you set a restart." : " Service picks back up the day after, on its usual weeks."}
        </p>
        {schedules.length === 0 ? (
          <p className="mt-4 text-sm text-stone-500">No running service to pause.</p>
        ) : (
          <>
            {schedules.length > 1 && (
              <div className="mt-4">
                <label className="text-[11px] font-semibold text-stone-500">Service</label>
                <select value={scheduleId} onChange={(e) => setScheduleId(e.target.value)} className={input}>
                  {schedules.map((s) => (
                    <option key={s.id} value={s.id}>{s.locationName}, {s.cadence}</option>
                  ))}
                </select>
              </div>
            )}
            <div className="mt-4 grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] font-semibold text-stone-500">First day off</label>
                <input type="date" min={today} value={from} onChange={(e) => setFrom(e.target.value)} className={input} />
              </div>
              <div>
                <label className="text-[11px] font-semibold text-stone-500">Last day off</label>
                <input type="date" min={from || today} value={to} onChange={(e) => setTo(e.target.value)} disabled={indefinite}
                  className={`${input} disabled:bg-stone-50 disabled:text-stone-300`} />
              </div>
            </div>
            <label className="mt-3 inline-flex cursor-pointer items-center gap-2 text-[12px] text-stone-700">
              <input type="checkbox" checked={indefinite} onChange={(e) => setOpenEnded(e.target.checked)} className="h-3.5 w-3.5 accent-amber-600" />
              Open-ended (no restart date yet)
            </label>
            <div className="mt-3">
              <label className="text-[11px] font-semibold text-stone-500">Name (optional)</label>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Winter break" className={input} />
            </div>
            <div className="mt-4">
              <PauseTermsFields terms={terms} onChange={setTerms} flatClient={flatClient} flatCleaner={flatCleaner} openEnded={indefinite} />
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button onClick={onClose} className="rounded-md px-3 py-2 text-[13px] font-semibold text-stone-500 hover:text-stone-700">Cancel</button>
              <button onClick={apply} disabled={saving}
                className="rounded-md px-4 py-2 text-[13px] font-semibold text-white disabled:opacity-60" style={{ background: "#D97706" }}>
                {saving ? "Saving…" : indefinite ? "Pause service" : "Add break"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  )
}
