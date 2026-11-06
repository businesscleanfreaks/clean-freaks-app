/**
 * What a pause does to one flat-rate service's month (lib/pause.ts).
 *
 * Client: credited only as chosen for the pause.
 *   none (pauseBilling FULL)     nothing
 *   share (REDUCE / VISITS)      the missed cleans' share of the month, counted
 *                                exactly as the invoice's proration counts them
 *                                (lib/proration.ts expectedServiceDates)
 *   custom (REDUCE / CUSTOM)     the amount, once, in the month the pause starts
 *
 * Flat-paid cleaner: their month is reduced
 *   SAME     the same way as the client's credit (the same fraction of their
 *            month); for a per-clean client, by the missed cleans' share
 *   CUSTOM   by the amount, once, in the month the pause starts
 * Pauses made before this existed (no kind stored) never reduced the cleaner,
 * and still don't.
 *
 * Neither ever goes below zero. Pure.
 */
import { expectedServiceDates, type ExpectedSchedule } from './proration'
import { calculateDayPauseCredit, calculateVisitPauseCredit, roundCurrency } from './pause-credit'

export interface PauseMoneyInterval extends ExpectedSchedule {
  id: string
  defaultClientRate: number
  defaultSubcontractorRate: number
  clientPayType: string
  subcontractorPayType: string
  pauseKind?: string | null
  pauseBilling?: string | null
  pauseCreditMode?: string | null
  pauseCreditAmount?: number | null
  pauseCleanerMode?: string | null
  pauseCleanerAmount?: number | null
}

export interface PauseMonthEffect {
  /** Taken off the client's flat month. */
  clientCredit: number
  /** Taken off the flat-paid cleaner's month. */
  cleanerReduction: number
}

const NONE: PauseMonthEffect = { clientCredit: 0, cleanerReduction: 0 }
const noon = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 12))
const daysInMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 12)).getUTCDate()

/** The terms in force in the month: the latest interval that had started by its end. */
function termsFor(group: readonly PauseMoneyInterval[], mEnd: Date) {
  const started = group.filter(s => noon(s.startDate) <= mEnd)
  const pool = started.length > 0 ? started : group
  return [...pool].sort((a, b) => b.startDate.getTime() - a.startDate.getTime())[0]
}

/**
 * The pause effect on one service (its intervals, as lib/flat-rate-groups
 * joins them) for the month mStart..mEnd.
 */
export function pauseMonthEffect(
  group: readonly PauseMoneyInterval[],
  monthStart: Date,
  monthEnd: Date,
): PauseMonthEffect {
  const mStart = noon(monthStart)
  const mEnd = noon(monthEnd)
  const paused = group.filter(s => {
    if (!s.pauseFrom) return false
    const from = noon(s.pauseFrom)
    const to = s.pauseTo ? noon(s.pauseTo) : mEnd
    return from <= mEnd && to >= mStart
  })
  if (paused.length === 0 || group.length === 0) return NONE

  const terms = termsFor(group, mEnd)
  const clientFlat = terms.clientPayType === 'FLAT_RATE' ? terms.defaultClientRate || 0 : 0
  const cleanerFlat = terms.subcontractorPayType === 'FLAT_RATE' ? terms.defaultSubcontractorRate || 0 : 0
  if (clientFlat <= 0 && cleanerFlat <= 0) return NONE

  const expected = expectedServiceDates(group, mStart, mEnd) ?? []
  let clientCredit = 0
  let cleanerReduction = 0

  for (const p of paused) {
    const from = noon(p.pauseFrom!)
    const to = p.pauseTo ? noon(p.pauseTo) : mEnd
    const missed = expected.filter(d => d >= from && d <= to).length
    const startsThisMonth = from >= mStart && from <= mEnd

    // The client's credit for this pause. Older pauses stored no billing:
    // the invoice has always read that as a share (lib/proration.ts).
    let credit = 0
    if (clientFlat > 0) {
      const billing = p.pauseBilling ?? 'REDUCE'
      const mode = p.pauseCreditMode ?? 'VISITS'
      if (billing === 'REDUCE' && mode === 'VISITS') {
        credit = calculateVisitPauseCredit(clientFlat, missed, expected.length)
      } else if (billing === 'REDUCE' && mode === 'CUSTOM' && startsThisMonth) {
        credit = Math.min(clientFlat, p.pauseCreditAmount ?? 0)
      } else if (billing === 'REDUCE' && mode === 'DAYS') {
        const overlapStart = from > mStart ? from : mStart
        const overlapEnd = to < mEnd ? to : mEnd
        const days = Math.floor((overlapEnd.getTime() - overlapStart.getTime()) / 86_400_000) + 1
        credit = calculateDayPauseCredit(clientFlat, days, daysInMonth(mStart))
      }
    }
    clientCredit += credit

    if (cleanerFlat > 0 && p.pauseKind) {
      if (p.pauseCleanerMode === 'CUSTOM') {
        if (startsThisMonth) cleanerReduction += Math.min(cleanerFlat, p.pauseCleanerAmount ?? 0)
      } else if (clientFlat > 0) {
        cleanerReduction += cleanerFlat * (credit / clientFlat)
      } else {
        cleanerReduction += calculateVisitPauseCredit(cleanerFlat, missed, expected.length)
      }
    }
  }

  return {
    clientCredit: roundCurrency(Math.min(clientFlat, clientCredit)),
    cleanerReduction: roundCurrency(Math.min(cleanerFlat, cleanerReduction)),
  }
}
