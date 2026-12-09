import { format } from "date-fns"

/**
 * To-do's account key for a visit: its client, pay group (or schedule) and
 * month, or the visit itself for one-off work. What each account owes comes
 * from lib/cleaner-pay.ts; buildSubcontractorPayLedger, which worked it out a
 * third way, is gone (Dec 9).
 */
export function payLedgerKey(job: {
  id: string
  date: Date | string
  scheduleId: string | null
  payGroupId?: string | null
  location: { id: string; client: { id: string } }
}): string {
  const monthKey = format(new Date(job.date), 'yyyy-MM')
  return job.scheduleId
    ? `${job.location.client.id}:${job.payGroupId ?? job.scheduleId}:${monthKey}`
    : `${job.location.client.id}:${job.location.id}:one-off:${job.id}`
}
