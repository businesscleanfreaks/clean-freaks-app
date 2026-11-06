"use client"

/**
 * What a pause does to the money, for the two break dialogs (the calendar's
 * and the profile's), so they offer the same choices (lib/pause.ts).
 *
 * A flat-rate client is credited nothing unless a credit is picked (Josh). A
 * flat-paid cleaner's month is reduced the same way as the client's credit,
 * or by a set amount. Per-clean work needs no choice: cleans in the break are
 * neither billed nor paid.
 */

export type PauseCredit = "none" | "share" | "custom"
export type PauseCleaner = "same" | "custom"

export interface PauseTerms {
  credit: PauseCredit
  creditAmount: string
  cleaner: PauseCleaner
  cleanerAmount: string
}

/** The starting choices: no credit for a break, the share after the start for an open-ended pause. */
export const initialPauseTerms = (openEnded: boolean): PauseTerms => ({
  credit: openEnded ? "share" : "none",
  creditAmount: "",
  cleaner: "same",
  cleanerAmount: "",
})

/** The request fields for the pause endpoint. */
export function pauseTermsBody(terms: PauseTerms, flatClient: boolean, flatCleaner: boolean) {
  return {
    ...(flatClient ? {
      credit: terms.credit,
      creditAmount: terms.credit === "custom" ? Number(terms.creditAmount) || 0 : null,
    } : {}),
    ...(flatCleaner ? {
      cleaner: terms.cleaner,
      cleanerAmount: terms.cleaner === "custom" ? Number(terms.cleanerAmount) || 0 : null,
    } : {}),
  }
}

/** Why the dialog can't be applied yet, or null. */
export function pauseTermsProblem(terms: PauseTerms, flatClient: boolean, flatCleaner: boolean): string | null {
  if (flatClient && terms.credit === "custom" && !(Number(terms.creditAmount) > 0)) return "Enter the credit amount."
  if (flatCleaner && terms.cleaner === "custom" && terms.cleanerAmount.trim() === "") return "Enter the amount to take off the cleaner's month."
  return null
}

const label = "mb-1.5 block text-[10px] font-bold uppercase tracking-[0.04em] text-[#7f8ea3]"
const note = "rounded-[9px] border border-[#cdeee5] bg-[#f2fbf9] px-3 py-2.5 text-[11px] leading-relaxed text-[#0f766e]"

function Choice({ on, title, sub, onClick }: { on: boolean; title: string; sub: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex-1 rounded-[10px] border px-2.5 py-2 text-left ${on ? "border-[#0b8557] bg-[#eaf5f0]" : "border-[#e2e8f0] bg-white"}`}
    >
      <span className="block text-[12px] font-bold text-[#0f172a]">{title}</span>
      <span className="mt-0.5 block text-[10.5px] leading-snug text-[#7f8ea3]">{sub}</span>
    </button>
  )
}

function Amount({ value, onChange, placeholder }: { value: string; onChange: (v: string) => void; placeholder: string }) {
  return (
    <div className="mt-2 flex items-center gap-1.5">
      <span className="text-[13px] text-[#7f8ea3]">$</span>
      <input
        type="text"
        inputMode="decimal"
        value={value}
        onChange={e => onChange(e.target.value.replace(/[^0-9.]/g, ""))}
        placeholder={placeholder}
        className="h-9 flex-1 rounded-lg border border-[#d2d8e0] bg-[#f6f7f9] px-3 text-[13px] outline-none focus:border-[#0b8557]"
      />
    </div>
  )
}

export function PauseTermsFields({
  terms,
  onChange,
  flatClient,
  flatCleaner,
  openEnded,
}: {
  terms: PauseTerms
  onChange: (terms: PauseTerms) => void
  flatClient: boolean
  flatCleaner: boolean
  openEnded: boolean
}) {
  const set = (patch: Partial<PauseTerms>) => onChange({ ...terms, ...patch })
  return (
    <div className="flex flex-col gap-3">
      <div>
        <span className={label}>Client&apos;s invoice</span>
        {flatClient ? (
          <>
            <div className="flex gap-2">
              <Choice on={terms.credit === "none"} onClick={() => set({ credit: "none" })} title="No credit"
                sub={openEnded ? "The month bills as usual" : "Invoice stays the same"} />
              <Choice on={terms.credit === "share"} onClick={() => set({ credit: "share" })} title="Credit the missed cleans"
                sub="Their share of the month" />
              <Choice on={terms.credit === "custom"} onClick={() => set({ credit: "custom" })} title="Custom credit"
                sub="One amount, on the first month" />
            </div>
            {terms.credit === "custom" && (
              <Amount value={terms.creditAmount} onChange={v => set({ creditAmount: v })} placeholder="Credit amount" />
            )}
            {openEnded && (
              <p className="mt-2 text-[11px] leading-snug text-[#7f8ea3]">Months after the pause starts are not billed.</p>
            )}
          </>
        ) : (
          <div className={note}>Billed per clean: cleans in the {openEnded ? "pause" : "break"} are not billed.</div>
        )}
      </div>
      <div>
        <span className={label}>Cleaner&apos;s pay</span>
        {flatCleaner ? (
          <>
            <div className="flex gap-2">
              <Choice on={terms.cleaner === "same"} onClick={() => set({ cleaner: "same" })} title="Same as the client"
                sub={flatClient ? "Reduced the same way" : "Their share of the missed cleans"} />
              <Choice on={terms.cleaner === "custom"} onClick={() => set({ cleaner: "custom" })} title="Custom amount"
                sub="Taken off their month" />
            </div>
            {terms.cleaner === "custom" && (
              <Amount value={terms.cleanerAmount} onChange={v => set({ cleanerAmount: v })} placeholder="Amount to take off (0 for none)" />
            )}
          </>
        ) : (
          <div className={note}>Paid per clean: cleans in the {openEnded ? "pause" : "break"} are not paid.</div>
        )}
      </div>
    </div>
  )
}
