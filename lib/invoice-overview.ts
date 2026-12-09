/**
 * Billing-period helpers for the Invoices page ("YYYY-MM").
 *
 * The page's money figures come from lib/invoice-ledger.ts (computeStats),
 * which counts what is still owed on part-paid invoices. The old
 * computeOverviewMetrics here added up full totals and nothing called it.
 */

/** Inclusive UTC bounds for a "YYYY-MM" period. */
export function monthBounds(period: string): { start: Date; end: Date } {
  const [yearRaw, monthRaw] = period.split('-')
  const year = Number(yearRaw)
  const month = Number(monthRaw) - 1
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 0, 23, 59, 59, 999)),
  }
}

export function isValidPeriod(period: string | null | undefined): period is string {
  if (!period) return false
  if (!/^\d{4}-\d{2}$/.test(period)) return false
  const month = Number(period.split('-')[1])
  return month >= 1 && month <= 12
}

export function currentPeriod(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}
