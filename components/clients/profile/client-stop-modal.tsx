"use client"

import { useState } from "react"
import { businessTodayKey } from "@/lib/business-time"
import { showApiError, showError, showSuccess } from "@/lib/toast"
import { C, Field, Modal } from "./ui"

/**
 * Stop a client, or restart a stopped one, from a date (lib/pause.ts).
 *
 * Stopping removes every visit from that date and changes nothing before it.
 * Restarting brings back the services the stop paused, from the restart date
 * only, on their usual weeks and with their skips.
 */
export function ClientStopModal({
  clientId,
  clientName,
  mode,
  onClose,
  onDone,
}: {
  clientId: string
  clientName: string
  mode: "stop" | "restart"
  onClose: () => void
  onDone: () => void
}) {
  const today = businessTodayKey()
  const [day, setDay] = useState(today)
  const [saving, setSaving] = useState(false)
  const stopping = mode === "stop"

  const apply = async () => {
    if (!day) { showError(stopping ? "Pick the first day without service." : "Pick the restart date."); return }
    setSaving(true)
    try {
      const res = await fetch(`/api/clients/${clientId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(stopping ? { isActive: false, stopFrom: day } : { isActive: true, restartFrom: day }),
      })
      if (!res.ok) { await showApiError(res, stopping ? "Couldn't stop the client" : "Couldn't restart the client"); return }
      showSuccess(stopping ? `${clientName} stopped` : `${clientName} restarts ${day === today ? "today" : "on " + shortDay(day)}`)
      onDone()
    } catch {
      showError(stopping ? "Couldn't stop the client. Please try again." : "Couldn't restart the client. Please try again.")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={stopping ? `Stop ${clientName}` : `Restart ${clientName}`}
      onClose={onClose}
      footer={
        <>
          <button className="cfp-btn ghost" onClick={onClose}>Cancel</button>
          <button className={`cfp-btn ${stopping ? "danger" : "primary"}`} disabled={saving || !day} onClick={apply}>
            {saving ? (stopping ? "Stopping…" : "Restarting…") : stopping ? "Stop client" : "Restart client"}
          </button>
        </>
      }
    >
      <p style={{ fontSize: 13, lineHeight: 1.5, color: C.sub, margin: "0 0 14px" }}>
        {stopping
          ? "Every visit from this date is removed, at every location. Visits before it, invoices and payments stay as they are. You can restart the client later."
          : "Visits come back from this date only, on the client's usual weeks, with their skips. Services stopped on their own before the client was stopped stay stopped."}
      </p>
      <Field label={stopping ? "Stop from" : "Restart on"}>
        <input type="date" className="cfp-input" min={today} value={day} onChange={e => setDay(e.target.value)} />
      </Field>
    </Modal>
  )
}

function shortDay(ymd: string): string {
  return new Date(`${ymd}T12:00:00.000Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
}
