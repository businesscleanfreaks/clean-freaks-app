/**
 * Which monthly expenses the Dashboard's projected net profit subtracts.
 *
 * It subtracted only a saved budget, and an unsaved budget (or one with a
 * blank field) read as $0, so "Net profit" was gross profit "after $0/mo
 * expenses" while real expenses sat in the expense list (Josh, Oct 27).
 *
 *   - a saved budget, when it has anything in it;
 *   - otherwise the average of the recent months that have expenses logged;
 *   - otherwise nothing, and the card says so.
 *
 * Pure: no Prisma, no clock.
 */

export type ExpenseSource = "budget" | "logged" | "none"

export interface ExpenseBasis {
  amount: number
  source: ExpenseSource
}

const round2 = (n: number) => Math.round(n * 100) / 100

export function projectedExpenseBasis(budgetTotal: number, loggedMonthTotals: readonly number[]): ExpenseBasis {
  if (budgetTotal > 0) return { amount: round2(budgetTotal), source: "budget" }
  const logged = loggedMonthTotals.filter(total => total > 0)
  if (logged.length > 0) {
    return { amount: round2(logged.reduce((sum, total) => sum + total, 0) / logged.length), source: "logged" }
  }
  return { amount: 0, source: "none" }
}

/** The line under the card's figure. */
export function expenseBasisLabel(basis: ExpenseBasis, format: (n: number) => string): string {
  switch (basis.source) {
    case "budget":
      return `after ${format(basis.amount)}/mo budgeted expenses`
    case "logged":
      return `after ${format(basis.amount)}/mo expenses (average of logged months)`
    case "none":
      return "no expenses entered yet"
  }
}

/**
 * A saved budget, read field by field: a blank or missing field is $0 and
 * the rest still count. One bad field used to throw the whole budget away.
 */
export function readBudget<K extends string>(saved: unknown, keys: readonly K[]): Record<K, number> {
  const source = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : {}
  const out = {} as Record<K, number>
  for (const key of keys) {
    const value = Number(source[key])
    out[key] = Number.isFinite(value) && value >= 0 ? value : 0
  }
  return out
}
