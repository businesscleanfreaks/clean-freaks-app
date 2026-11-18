export function roundCurrency(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

/**
 * The missed cleans' share of a flat month, to the cent. It was rounded to
 * whole dollars: 2 of 4 Saturdays off a $645 month credited $323 and billed
 * $322.00 instead of $322.50 (Josh, Nov 18).
 */
export function calculateVisitPauseCredit(
  monthlyRate: number,
  skippedVisits: number,
  expectedVisits: number,
) {
  if (monthlyRate <= 0 || skippedVisits <= 0 || expectedVisits <= 0) return 0
  return roundCurrency(Math.min(monthlyRate, skippedVisits * (monthlyRate / expectedVisits)))
}

export function calculateDayPauseCredit(
  monthlyRate: number,
  pausedDays: number,
  daysInMonth: number,
) {
  if (monthlyRate <= 0 || pausedDays <= 0 || daysInMonth <= 0) return 0
  return roundCurrency(Math.min(monthlyRate, monthlyRate * (pausedDays / daysInMonth)))
}

/** A flat cleaner month less its pause reduction (lib/pause-money.ts), never below zero. */
export function reducedFlatMonth(month: number, reduction: number | undefined): number {
  if (!reduction) return month
  return Math.max(0, roundCurrency(month - reduction))
}
