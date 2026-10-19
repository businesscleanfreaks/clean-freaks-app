import { requireAuth } from "@/lib/auth"
import { InvoicingWorkspace } from "@/components/invoices/workspace/invoicing-workspace"

export const dynamic = "force-dynamic"

// The left-to-right review workspace (list │ verdict │ preview │ recipients).
// /invoices is now the overview, so the workspace lives here. Review on the
// overview passes the month and the row clicked, so that row opens, not the
// first in the queue.
export default async function InvoicingWorkspacePage({
  searchParams,
}: {
  searchParams: { month?: string; candidate?: string }
}) {
  await requireAuth()
  const month = /^\d{4}-\d{2}$/.test(searchParams.month ?? "") ? searchParams.month : undefined
  const candidate = searchParams.candidate || undefined
  return <InvoicingWorkspace initialMonth={month} focusCandidateId={candidate} />
}
