"use client"

import { useEffect, useState } from "react"
import { Check, Copy, Loader2 } from "lucide-react"
import { showError, showSuccess } from "@/lib/toast"

interface Status {
  on: boolean
  createdAt: string | null
  lastUsedAt: string | null
}

const when = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
    : null

const btn =
  "inline-flex items-center gap-2 rounded-[9px] px-4 py-[9px] text-[13.5px] font-bold transition-colors disabled:opacity-60"

/**
 * Settings > ChatGPT: the read-only connector (business rule 30).
 * The address is shown once, right after it is made; the app keeps only a
 * fingerprint of it, so a lost address is replaced, not looked up.
 */
export function ChatGptForm() {
  const [status, setStatus] = useState<Status | null>(null)
  const [address, setAddress] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<"new" | "off" | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    fetch("/api/settings/chatgpt")
      .then(r => (r.ok ? r.json() : Promise.reject()))
      .then(setStatus)
      .catch(() => showError("Could not load the ChatGPT connection"))
  }, [])

  const make = async () => {
    setBusy(true)
    try {
      const res = await fetch("/api/settings/chatgpt", { method: "POST" })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Could not make the address")
      setStatus({ on: data.on, createdAt: data.createdAt, lastUsedAt: data.lastUsedAt })
      setAddress(data.address)
      setCopied(false)
    } catch (error) {
      showError(error instanceof Error ? error.message : "Could not make the address")
    } finally {
      setBusy(false)
      setConfirm(null)
    }
  }

  const turnOff = async () => {
    setBusy(true)
    try {
      const res = await fetch("/api/settings/chatgpt", { method: "DELETE" })
      const data = await res.json()
      if (!res.ok) throw new Error(data.error || "Could not turn it off")
      setStatus(data)
      setAddress(null)
      showSuccess("ChatGPT can no longer read the app")
    } catch (error) {
      showError(error instanceof Error ? error.message : "Could not turn it off")
    } finally {
      setBusy(false)
      setConfirm(null)
    }
  }

  const copy = async () => {
    if (!address) return
    try {
      await navigator.clipboard.writeText(address)
      setCopied(true)
    } catch {
      showError("Could not copy. Select the address and copy it by hand.")
    }
  }

  return (
    <div>
      <div className="mb-[26px]">
        <h1 className="m-0 text-[24px] font-extrabold tracking-[-0.02em]">ChatGPT</h1>
        <div className="mt-[5px] text-[13.5px] text-[#6b6f73]">
          Let your ChatGPT account read the app, so you can ask it about the schedule, invoices, payments, who owes
          you, cleaner pay and the dashboard. ChatGPT can only read. It cannot change, add or delete anything.
        </div>
      </div>

      {!status ? (
        <div className="flex items-center justify-center py-16 text-zinc-400">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      ) : (
        <div className="flex flex-col gap-5">
          <div className="rounded-[14px] border border-[#e9e9e6] bg-white px-5 py-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-[14.5px] font-bold">{status.on ? "On" : "Off"}</div>
                <div className="mt-px text-[12.5px] text-[#7e8489]">
                  {status.on
                    ? `Address made ${when(status.createdAt)}. ${status.lastUsedAt ? `Last read ${when(status.lastUsedAt)}.` : "Not used yet."}`
                    : "ChatGPT cannot read the app."}
                </div>
              </div>
              {!status.on ? (
                <button type="button" onClick={make} disabled={busy} className={`${btn} bg-[#0b7a4e] text-white hover:bg-[#096a43]`}>
                  {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                  Turn on
                </button>
              ) : confirm === null ? (
                <div className="flex gap-2">
                  <button type="button" onClick={() => setConfirm("new")} disabled={busy} className={`${btn} border border-[#dededa] bg-white hover:bg-[#f4f4f2]`}>
                    Make a new address
                  </button>
                  <button type="button" onClick={() => setConfirm("off")} disabled={busy} className={`${btn} border border-[#f0d3d3] bg-white text-[#b42318] hover:bg-[#fdf3f2]`}>
                    Turn off
                  </button>
                </div>
              ) : null}
            </div>

            {confirm && (
              <div className="mt-4 rounded-[10px] bg-[#fbf7ec] px-4 py-3 text-[13px] text-[#5c4a1a]">
                {confirm === "new"
                  ? "The old address stops working right away. You will need to put the new one into ChatGPT."
                  : "ChatGPT stops being able to read the app right away. You can turn it on again later with a new address."}
                <div className="mt-3 flex gap-2">
                  <button
                    type="button"
                    onClick={confirm === "new" ? make : turnOff}
                    disabled={busy}
                    className={`${btn} ${confirm === "new" ? "bg-[#0b7a4e] text-white hover:bg-[#096a43]" : "bg-[#b42318] text-white hover:bg-[#9a1d14]"}`}
                  >
                    {busy && <Loader2 className="h-4 w-4 animate-spin" />}
                    {confirm === "new" ? "Make a new address" : "Turn off"}
                  </button>
                  <button type="button" onClick={() => setConfirm(null)} disabled={busy} className={`${btn} border border-[#dededa] bg-white hover:bg-[#f4f4f2]`}>
                    Keep it as it is
                  </button>
                </div>
              </div>
            )}
          </div>

          {address && (
            <div className="rounded-[14px] border border-[#cfe7da] bg-[#f3faf6] px-5 py-4">
              <div className="text-[14px] font-bold">Your ChatGPT address</div>
              <div className="mt-1 text-[12.5px] text-[#55585c]">
                Copy it now. It is shown only this once. Keep it private: anyone with this address can read the app.
              </div>
              <div className="mt-3 flex gap-2">
                <input
                  readOnly
                  value={address}
                  onFocus={e => e.currentTarget.select()}
                  className="min-w-0 flex-1 rounded-[9px] border border-[#dededa] bg-white px-3 py-[9px] font-mono text-[12.5px]"
                />
                <button type="button" onClick={copy} className={`${btn} bg-[#0b7a4e] text-white hover:bg-[#096a43]`}>
                  {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          )}

          <div className="rounded-[14px] border border-[#e9e9e6] bg-white px-5 py-4 text-[13.5px] text-[#2b2d30]">
            <div className="mb-2 text-[14px] font-bold">Adding it to ChatGPT (once, for the shared account)</div>
            <ol className="m-0 list-decimal space-y-1.5 pl-5">
              <li>Turn it on above and copy the address.</li>
              <li>In ChatGPT on the web, open Settings, then Apps and Connectors. Under Advanced settings, turn on Developer mode.</li>
              <li>Back in Apps and Connectors, choose Create.</li>
              <li>Name: Clean Freaks. Server address (MCP server URL): paste the address. Authentication: No authentication. Tick that you trust it, then Create.</li>
              <li>In a new chat, pick Clean Freaks from the + menu, then ask, for example: &quot;Who owes us money right now?&quot;</li>
            </ol>
            <div className="mt-3 text-[12.5px] text-[#7e8489]">
              ChatGPT may label these buttons a little differently. It can read client names, schedules, money figures and
              cleaner pay. It never sees passwords, login details, W-9s, cleaner files, or door and alarm codes.
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
