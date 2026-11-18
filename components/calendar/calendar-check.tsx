"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { ArrowLeft, ChevronLeft, ChevronRight, Loader2, RefreshCw } from "lucide-react"
import { businessTodayKey } from "@/lib/business-time"
import { showApiError, showError, showSuccess } from "@/lib/toast"

/**
 * The Google Calendar check (business rules 27 and 28): what the app and
 * Google Calendar disagree on for a month, with where each came from.
 * Read only: nothing is changed on either side.
 */

interface Line { day: string; text: string; jobId: string | null; googleTitle: string | null }
interface Group {
  kind: "moved" | "time" | "google_only" | "app_only" | "cancelled_in_google" | "skipped_in_app"
  locationId: string
  clientId: string
  clientName: string
  locationName: string
  googleTitle: string | null
  text: string
  lines: Line[]
}
interface Unplaced { key: string; title: string; days: string[]; events?: { day: string; start: string | null }[]; candidates: string[] }
interface Result {
  month: string
  fetchedAt: string
  events: number
  matchedEvents: number
  checkedVisits: number
  groups: Group[]
  unplaced: Unplaced[]
  places: { locationId: string; label: string }[]
}

const KIND: Record<Group["kind"], { label: string; cls: string }> = {
  moved: { label: "Different day", cls: "bg-amber-50 text-amber-800 border-amber-200" },
  time: { label: "Different time", cls: "bg-sky-50 text-sky-800 border-sky-200" },
  google_only: { label: "Only in Google Calendar", cls: "bg-violet-50 text-violet-800 border-violet-200" },
  app_only: { label: "Only in the app", cls: "bg-rose-50 text-rose-800 border-rose-200" },
  cancelled_in_google: { label: "Cancelled in Google Calendar", cls: "bg-stone-100 text-stone-700 border-stone-200" },
  skipped_in_app: { label: "Skipped in the app", cls: "bg-stone-100 text-stone-700 border-stone-200" },
}

const monthLabel = (m: string) => new Date(`${m}-01T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" })
const shiftMonth = (m: string, by: number) => {
  const [y, mo] = m.split("-").map(Number)
  const d = new Date(Date.UTC(y, mo - 1 + by, 1))
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`
}
const shortDay = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" })
const clock = (t: string | null) => {
  if (!t) return "all day"
  const [h, m] = t.split(":").map(Number)
  return `${h % 12 || 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
}
/** Every unplaced event, one each (older answers without `events` fall back to the days). */
const eventsOf = (u: Unplaced) => u.events ?? u.days.map(day => ({ day, start: null as string | null }))

export function CalendarCheck() {
  const [month, setMonth] = useState(() => businessTodayKey().slice(0, 7))
  const [result, setResult] = useState<Result | null>(null)
  const [loading, setLoading] = useState(false)
  const [needsAddress, setNeedsAddress] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [address, setAddress] = useState("")
  const [editingAddress, setEditingAddress] = useState(false)
  const [savingAddress, setSavingAddress] = useState(false)
  const [open, setOpen] = useState<Set<string>>(new Set())

  const run = useCallback(async (m: string) => {
    setLoading(true)
    setProblem(null)
    try {
      const res = await fetch(`/api/calendar-check?month=${m}`, { cache: "no-store" })
      const data = await res.json().catch(() => null)
      if (res.status === 409) { setNeedsAddress(true); setResult(null); return }
      if (!res.ok) { setProblem(data?.error || "The check failed. Try again in a minute."); return }
      setNeedsAddress(false)
      setResult(data as Result)
    } catch {
      setProblem("The check failed. Try again in a minute.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { run(month) }, [month, run])

  const saveAddress = async () => {
    if (!address.trim()) { showError("Paste the secret address."); return }
    setSavingAddress(true)
    try {
      const res = await fetch("/api/calendar-check/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ icsUrl: address.trim() }),
      })
      if (!res.ok) { await showApiError(res, "Couldn't save the address"); return }
      setAddress("")
      setEditingAddress(false)
      showSuccess("Address saved")
      run(month)
    } finally {
      setSavingAddress(false)
    }
  }

  const assign = async (key: string, locationId: string) => {
    const res = await fetch("/api/calendar-check/aliases", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, locationId }),
    })
    if (!res.ok) { await showApiError(res, "Couldn't save that"); return }
    showSuccess("Saved. Checking again.")
    run(month)
  }

  const toggle = (key: string) => setOpen(prev => {
    const next = new Set(prev)
    if (next.has(key)) next.delete(key); else next.add(key)
    return next
  })

  const total = result ? result.groups.length : 0
  // Every Google event the check could not tie to a client, counted one by one:
  // nothing there is compared, so nothing can be allowed to hide there.
  const unplacedCount = result ? result.unplaced.reduce((n, u) => n + eventsOf(u).length, 0) : 0

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
      <Link href="/calendar" className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-stone-500 hover:text-stone-700">
        <ArrowLeft className="h-3.5 w-3.5" /> Calendar
      </Link>
      <div className="mt-2 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-extrabold tracking-tight text-stone-900">Google Calendar check</h1>
          <p className="mt-1 text-[13px] text-stone-500">
            What the app and your Google Calendar disagree on. Nothing is changed on either side: fix whichever one is wrong.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="Previous month" onClick={() => setMonth(m => shiftMonth(m, -1))} className="rounded-md border border-stone-200 bg-white p-1.5 text-stone-600 hover:bg-stone-50"><ChevronLeft className="h-4 w-4" /></button>
          <span className="min-w-[130px] text-center text-[14px] font-bold text-stone-800">{monthLabel(month)}</span>
          <button type="button" aria-label="Next month" onClick={() => setMonth(m => shiftMonth(m, 1))} className="rounded-md border border-stone-200 bg-white p-1.5 text-stone-600 hover:bg-stone-50"><ChevronRight className="h-4 w-4" /></button>
          <button type="button" onClick={() => run(month)} disabled={loading} className="ml-1 inline-flex items-center gap-1.5 rounded-md border border-stone-200 bg-white px-3 py-1.5 text-[12.5px] font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-60">
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />} Check again
          </button>
        </div>
      </div>

      {(needsAddress || editingAddress) && (
        <div className="mt-5 rounded-xl border border-stone-200 bg-white p-4">
          <p className="text-[13.5px] font-bold text-stone-800">The calendar&apos;s secret address</p>
          <p className="mt-1 text-[12.5px] leading-relaxed text-stone-500">
            In Google Calendar, open the jobs calendar&apos;s settings, go to &quot;Integrate calendar&quot;, and copy &quot;Secret address in iCal format&quot;.
            It is stored encrypted and only used to read the calendar. If you ever reset it in Google, paste the new one here.
          </p>
          <div className="mt-3 flex gap-2">
            <input
              type="password"
              autoComplete="off"
              value={address}
              onChange={e => setAddress(e.target.value)}
              placeholder="https://calendar.google.com/calendar/ical/.../basic.ics"
              className="min-w-0 flex-1 rounded-md border border-stone-200 px-3 py-2 text-[13px] outline-none focus:border-stone-400"
            />
            <button type="button" onClick={saveAddress} disabled={savingAddress} className="rounded-md bg-teal-700 px-4 py-2 text-[13px] font-semibold text-white disabled:opacity-60">
              {savingAddress ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}

      {problem && <div className="mt-5 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-[13px] text-rose-800">{problem}</div>}

      {loading && !result && <div className="mt-10 flex justify-center text-stone-400"><Loader2 className="h-5 w-5 animate-spin" /></div>}

      {result && (
        <>
          <p className="mt-5 text-[12.5px] text-stone-500">
            Read {result.events} Google Calendar events for {monthLabel(result.month)} at{" "}
            {new Date(result.fetchedAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}, placed {result.matchedEvents} of them,
            and compared {result.checkedVisits} app visits.{" "}
            {unplacedCount > 0 && (
              <a href="#unplaced" className="font-semibold text-amber-700 hover:underline">
                {unplacedCount} event{unplacedCount === 1 ? "" : "s"} couldn&apos;t be placed and aren&apos;t compared: see the list below.
              </a>
            )}{" "}
            <button type="button" onClick={() => setEditingAddress(true)} className="font-semibold text-teal-700 hover:underline">Change the address</button>
          </p>

          <h2 className="mt-5 text-[15px] font-extrabold text-stone-900">
            {total === 0
              ? unplacedCount === 0 ? "The app and Google Calendar agree." : "Every event the app could place agrees."
              : `${total} thing${total === 1 ? "" : "s"} to check`}
          </h2>
          <div className="mt-3 space-y-2">
            {result.groups.map(g => {
              const key = `${g.kind}|${g.locationId}|${g.lines[0]?.day}|${g.text}`
              const isOpen = open.has(key)
              return (
                <div key={key} className="rounded-xl border border-stone-200 bg-white px-4 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Link href={`/clients/${g.clientId}`} className="text-[14px] font-bold text-stone-900 hover:underline">
                      {g.clientName}{g.locationName !== g.clientName ? `, ${g.locationName}` : ""}
                    </Link>
                    <span className={`rounded-md border px-2 py-0.5 text-[11px] font-semibold ${KIND[g.kind].cls}`}>{KIND[g.kind].label}</span>
                  </div>
                  <p className="mt-1 text-[13px] text-stone-700">{g.text}</p>
                  {g.googleTitle && <p className="mt-0.5 text-[11.5px] text-stone-400">Google Calendar event: &quot;{g.googleTitle}&quot;</p>}
                  {g.lines.length > 1 && (
                    <button type="button" onClick={() => toggle(key)} className="mt-1.5 text-[12px] font-semibold text-teal-700 hover:underline">
                      {isOpen ? "Hide the days" : `Show the ${g.lines.length} days`}
                    </button>
                  )}
                  {isOpen && (
                    <ul className="mt-2 space-y-0.5 border-t border-stone-100 pt-2 text-[12px] text-stone-600">
                      {g.lines.map((l, i) => <li key={`${l.day}-${i}`}>{l.text}</li>)}
                    </ul>
                  )}
                </div>
              )
            })}
          </div>

          {result.unplaced.length > 0 && (
            <>
              <h2 id="unplaced" className="mt-8 scroll-mt-4 text-[15px] font-extrabold text-stone-900">
                {unplacedCount} Google Calendar event{unplacedCount === 1 ? "" : "s"} the app can&apos;t place
              </h2>
              <p className="mt-1 text-[12.5px] text-stone-500">
                These aren&apos;t compared with the app, so check each one. Their names don&apos;t clearly match one client. Pick the place once and the check will use it from then on. If it&apos;s a client the app doesn&apos;t have yet, it&apos;s missing from the app.
              </p>
              <div className="mt-3 space-y-2">
                {result.unplaced.map(u => (
                  <div key={u.key} className="flex flex-wrap items-center gap-3 rounded-xl border border-stone-200 bg-white px-4 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-[13.5px] font-bold text-stone-800">&quot;{u.title}&quot;</p>
                      <p className="mt-0.5 text-[12px] text-stone-500">
                        {eventsOf(u).length} event{eventsOf(u).length === 1 ? "" : "s"}
                        {u.candidates.length > 0 ? `. Could be: ${u.candidates.join(" or ")}` : ""}
                      </p>
                      <ul className="mt-1.5 flex flex-wrap gap-1.5">
                        {eventsOf(u).map((e, i) => (
                          <li key={`${e.day}-${e.start}-${i}`} className="rounded-md border border-stone-200 bg-stone-50 px-2 py-0.5 text-[11.5px] text-stone-700">
                            {shortDay(e.day)}, {clock(e.start)}
                          </li>
                        ))}
                      </ul>
                    </div>
                    <select
                      defaultValue=""
                      onChange={e => e.target.value && assign(u.key, e.target.value)}
                      className="max-w-[260px] rounded-md border border-stone-200 px-2 py-1.5 text-[12.5px]"
                    >
                      <option value="">This is…</option>
                      {result.places.map(p => <option key={p.locationId} value={p.locationId}>{p.label}</option>)}
                    </select>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </div>
  )
}
