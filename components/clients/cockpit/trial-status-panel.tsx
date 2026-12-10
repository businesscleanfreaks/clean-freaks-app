"use client"

import { useMemo, useState } from "react"
import { showSuccess, showError, showApiError, showWarning } from "@/lib/toast"
import { keptAfterEndNote } from "@/lib/schedule-end-note"
import type { ClientWithDetails } from "@/lib/types"
import { hasHappened } from "@/lib/business-time"

type LooseSchedule = {
  id: string
  isActive?: boolean
  endDate?: string | Date | null
  startDate?: string | Date | null
  defaultClientRate?: number | null
}
type LooseJob = { scheduleId?: string | null; date: string | Date; status?: string | null; isTrial?: boolean | null }

function toDate(v: string | Date | null | undefined): Date | null {
  if (!v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}
function isoToday(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
function addDaysIso(base: Date, n: number): string {
  const d = new Date(base)
  d.setDate(d.getDate() + n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`
}
function fmt(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
}

/**
 * Trial cockpit panel: window + progress + days-left, plus the three decisions —
 * Convert to recurring (clear the trial end + apply the proposed rate), Extend
 * (push the end out), End (stop after today). All via the schedule PUT route,
 * which regenerates jobs.
 */
export function TrialStatusPanel({
  client,
  proposedRate,
  onDone,
}: {
  client: ClientWithDetails
  proposedRate?: string | null
  onDone: () => void
}) {
  // The trial schedule is the active schedule carrying the trial end date.
  const sched = useMemo<LooseSchedule | null>(() => {
    for (const loc of client.locations || []) {
      const withEnd = ((loc.schedules || []) as LooseSchedule[]).find((s) => s.isActive && s.endDate)
      if (withEnd) return withEnd
    }
    for (const loc of client.locations || []) {
      const any = ((loc.schedules || []) as LooseSchedule[]).find((s) => s.isActive)
      if (any) return any
    }
    return null
  }, [client])

  const [busy, setBusy] = useState<null | "extend" | "convert" | "end">(null)
  const [extendOpen, setExtendOpen] = useState(false)
  const [newEnd, setNewEnd] = useState("")
  const [confirmEnd, setConfirmEnd] = useState(false)
  const [convertOpen, setConvertOpen] = useState(false)
  const [regularFrom, setRegularFrom] = useState("")
  const [regularRate, setRegularRate] = useState("")

  // Trial cleans booked outside the trial schedule (The Beehive's last night,
  // Nov 1, is its own visit) are part of the trial too: the window runs to the
  // last of them, as the Dashboard's Trials card says (Josh, Oct 23).
  const extraTrialCleans = useMemo(
    () => (client.locations || []).flatMap((l) => (l.jobs || []) as LooseJob[])
      .filter((j) => j.isTrial && j.scheduleId !== sched?.id && j.status !== "CANCELLED"),
    [client, sched],
  )
  const start = toDate(sched?.startDate)
  const scheduleEnd = toDate(sched?.endDate)
  const lastExtra = extraTrialCleans.reduce<Date | null>((latest, j) => {
    const d = toDate(j.date)
    return d && (!latest || d > latest) ? d : latest
  }, null)
  const end = scheduleEnd && lastExtra && lastExtra > scheduleEnd ? lastExtra : scheduleEnd

  const { completed, total, daysLeft } = useMemo(() => {
    if (!sched || !start) return { completed: 0, total: 0, daysLeft: null as number | null }
    const winEnd = end || new Date()
    const jobs = (client.locations || []).flatMap((l) => (l.jobs || []) as LooseJob[]).filter((j) => {
      if (j.scheduleId !== sched.id && !extraTrialCleans.includes(j)) return false
      const d = toDate(j.date)
      return d ? d >= start && d <= winEnd && j.status !== "CANCELLED" : false
    })
    const done = jobs.filter((j) => hasHappened(j)).length
    let dl: number | null = null
    if (end) {
      const today = new Date(); today.setHours(0, 0, 0, 0)
      dl = Math.max(0, Math.ceil((end.getTime() - today.getTime()) / 86400000))
    }
    return { completed: done, total: jobs.length, daysLeft: dl }
  }, [client, sched, start, end, extraTrialCleans])

  if (!sched) return null

  const progress = total > 0 ? Math.min(1, completed / total) : 0
  const ended = end ? end.getTime() < Date.now() : false
  const statusLabel = !end ? "No end date" : ended ? "Trial ended" : daysLeft === 0 ? "Last day" : `${daysLeft} day${daysLeft === 1 ? "" : "s"} left`
  const urgent = ended || (daysLeft != null && daysLeft <= 14)

  const putSchedule = async (data: Record<string, unknown>, kind: "extend" | "convert" | "end", ok: string) => {
    setBusy(kind)
    try {
      const res = await fetch(`/api/schedules/${sched.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      })
      if (!res.ok) { await showApiError(res, `Failed to ${kind} trial`); return }
      showSuccess(ok)
      const kept = keptAfterEndNote((await res.json().catch(() => null))?.afterEnd)
      if (kept) showWarning(kept)
      setExtendOpen(false)
      setConfirmEnd(false)
      onDone()
    } catch { showError(`Failed to ${kind} trial`) } finally { setBusy(null) }
  }

  // Regular service continues from the day after the trial (or today, if it
  // has ended) without filling the gap or repricing the trial's cleans
  // (app/api/schedules/[id]/convert-trial, week 3 item 12).
  const openConvert = () => {
    const today = isoToday()
    const dayAfter = scheduleEnd ? addDaysIso(scheduleEnd, 1) : today
    setRegularFrom(dayAfter > today ? dayAfter : today)
    const proposed = proposedRate ? parseFloat(proposedRate.replace(/[^0-9.]/g, "")) : NaN
    setRegularRate(String(!Number.isNaN(proposed) && proposed > 0 ? proposed : sched.defaultClientRate ?? ""))
    setConvertOpen((v) => !v)
  }
  const convert = async () => {
    setBusy("convert")
    try {
      const rate = parseFloat(regularRate)
      const res = await fetch(`/api/schedules/${sched.id}/convert-trial`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startDate: regularFrom, ...(!Number.isNaN(rate) && rate >= 0 ? { defaultClientRate: rate } : {}) }),
      })
      if (!res.ok) { await showApiError(res, "Failed to convert trial"); return }
      showSuccess(`Regular service from ${fmt(new Date(`${regularFrom}T12:00:00`))}`)
      setConvertOpen(false)
      onDone()
    } catch { showError("Failed to convert trial") } finally { setBusy(null) }
  }

  return (
    <section className="rounded-[10px] bg-white" style={{ border: `1px solid ${urgent ? "#FDE68A" : "#BFDBFE"}` }}>
      <div className="px-5 pt-4 pb-3">
        <div className="flex items-center justify-between">
          <span className="text-[10px] font-semibold uppercase tracking-[0.06em]" style={{ color: urgent ? "#B45309" : "#1D4ED8" }}>
            Trial{start && end ? `, ${fmt(start)} – ${fmt(end)}` : ""}
          </span>
          <span className="text-[12px] font-bold" style={{ color: urgent ? "#B45309" : "#1D4ED8" }}>{statusLabel}</span>
        </div>

        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100">
          <div className="h-full rounded-full" style={{ width: `${progress * 100}%`, background: "#2563EB" }} />
        </div>
        <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-500">
          <span>{completed} of {total} cleans completed</span>
          {proposedRate && <span>Proposed: {proposedRate}</span>}
        </div>
      </div>

      <div className="flex flex-wrap gap-2 border-t px-5 py-3" style={{ borderColor: "#F4F4F5", background: urgent ? "#FFFBEB" : "#FAFAFA" }}>
        <button onClick={openConvert} disabled={busy !== null}
          className="rounded-md px-3 py-1.5 text-[12px] font-semibold text-white disabled:opacity-60" style={{ background: "#2563EB" }}>
          {busy === "convert" ? "Converting…" : "Convert to recurring"}
        </button>
        <button onClick={() => { setNewEnd(addDaysIso(end || new Date(), 14)); setExtendOpen((v) => !v) }} disabled={busy !== null}
          className="rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-60">
          Extend trial
        </button>
        <button onClick={() => setConfirmEnd((v) => !v)} disabled={busy !== null}
          className="rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-[12px] font-semibold text-zinc-700 hover:bg-zinc-50 disabled:opacity-60">
          End service
        </button>
      </div>

      {convertOpen && (
        <div className="flex flex-wrap items-end gap-2 border-t border-zinc-100 px-5 py-3">
          <div>
            <label className="block text-[11px] font-semibold text-zinc-500">Regular service starts</label>
            <input type="date" value={regularFrom} min={isoToday()} onChange={(e) => setRegularFrom(e.target.value)}
              className="mt-1 rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-zinc-400" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold text-zinc-500">Client price</label>
            <input type="number" step="0.01" value={regularRate} onChange={(e) => setRegularRate(e.target.value)}
              className="mt-1 w-28 rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-zinc-400" />
          </div>
          <button onClick={convert} disabled={busy !== null || !regularFrom}
            className="rounded-md px-3 py-1.5 text-[12px] font-semibold text-white disabled:opacity-60" style={{ background: "#2563EB" }}>
            {busy === "convert" ? "Converting…" : "Convert"}
          </button>
          <button onClick={() => setConvertOpen(false)} className="px-2 py-1.5 text-[12px] font-semibold text-zinc-500">Cancel</button>
          <p className="w-full text-[11px] text-zinc-400">The trial&apos;s cleans keep their price. Days between the trial and this date get no cleans.</p>
        </div>
      )}

      {extendOpen && (
        <div className="flex flex-wrap items-end gap-2 border-t border-zinc-100 px-5 py-3">
          <div>
            <label className="block text-[11px] font-semibold text-zinc-500">New trial end</label>
            <input type="date" value={newEnd} onChange={(e) => setNewEnd(e.target.value)}
              className="mt-1 rounded-md border border-zinc-200 px-2.5 py-1.5 text-[13px] outline-none focus:border-zinc-400" />
          </div>
          <button onClick={() => putSchedule({ endDate: newEnd }, "extend", "Trial extended")} disabled={busy !== null || !newEnd}
            className="rounded-md px-3 py-1.5 text-[12px] font-semibold text-white disabled:opacity-60" style={{ background: "#0D9488" }}>
            {busy === "extend" ? "Extending…" : "Apply"}
          </button>
          <button onClick={() => setExtendOpen(false)} className="px-2 py-1.5 text-[12px] font-semibold text-zinc-500">Cancel</button>
        </div>
      )}

      {confirmEnd && (
        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-100 px-5 py-3">
          <span className="text-[12px] text-zinc-600">End service after today? Upcoming cleans will be removed.</span>
          <button onClick={() => putSchedule({ endDate: isoToday() }, "end", "Service ended")} disabled={busy !== null}
            className="rounded-md px-3 py-1.5 text-[12px] font-semibold text-white disabled:opacity-60" style={{ background: "#DC2626" }}>
            {busy === "end" ? "Ending…" : "Yes, end service"}
          </button>
          <button onClick={() => setConfirmEnd(false)} className="px-2 py-1.5 text-[12px] font-semibold text-zinc-500">Cancel</button>
        </div>
      )}
    </section>
  )
}
