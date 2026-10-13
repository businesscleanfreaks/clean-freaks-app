import { isPracticeCopy } from "@/lib/practice-copy"

/**
 * Always-visible marker on the practice copy, so nobody mistakes it for the
 * real app. Fixed and click-through, so it never moves or covers the layout.
 */
export function PracticeBanner() {
  if (!isPracticeCopy()) return null
  return (
    <div
      role="status"
      className="pointer-events-none fixed bottom-3 left-1/2 z-[60] -translate-x-1/2 rounded-full px-3.5 py-1.5 text-[12px] font-semibold shadow-md"
      style={{ background: "#FEF3C7", border: "1px solid #F59E0B", color: "#78350F" }}
    >
      Practice copy · changes here never touch the real app, and it never emails clients
    </div>
  )
}
