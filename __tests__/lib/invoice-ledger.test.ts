import { describe, expect, it } from 'vitest'
import {
  toLedgerRow,
  deriveKind,
  sortRows,
  filterByTab,
  tabCounts,
  computeStats,
  type LedgerSource,
} from '@/lib/invoice-ledger'

const NOW = new Date('2026-07-20T12:00:00Z')

const src = (over: Partial<LedgerSource> & { id: string }): LedgerSource => ({
  invoiceNumber: `INV-${over.id}`,
  clientName: 'Client',
  status: 'DRAFT',
  totalAmount: 100,
  dateDue: null,
  datePaid: null,
  scheduledSendAt: null,
  billingType: 'PER_CLEAN',
  isOneOff: false,
  paymentMethod: null,
  paymentReference: null,
  clearingSince: null,
  trackOnly: false,
  ...over,
})

const row = (over: Partial<LedgerSource> & { id: string }) => toLedgerRow(src(over), NOW)

describe('ledger status derivation', () => {
  it('maps a plain draft to "To send"', () => {
    expect(row({ id: '1', status: 'DRAFT' }).ledgerStatus).toBe('To send')
  })

  it('maps a draft with a scheduled send to "Scheduled", not "To send"', () => {
    const r = row({ id: '1', status: 'DRAFT', scheduledSendAt: '2026-08-14T12:00:00Z' })
    expect(r.ledgerStatus).toBe('Scheduled')
    expect(r.subtext).toBe('Scheduled to send on Aug 14')
  })

  it('separates sent invoices into unpaid vs payment late by due date', () => {
    expect(row({ id: '1', status: 'SENT', dateDue: '2026-08-01T12:00:00Z' }).ledgerStatus).toBe('Sent: Unpaid')
    const late = row({ id: '2', status: 'SENT', dateDue: '2026-07-10T12:00:00Z' })
    expect(late.ledgerStatus).toBe('Payment late')
    expect(late.daysLate).toBe(10)
  })

  it('treats paid as "Sent: Paid" even when the due date has passed', () => {
    const r = row({ id: '1', status: 'PAID', dateDue: '2026-01-01T12:00:00Z' })
    expect(r.ledgerStatus).toBe('Sent: Paid')
    expect(r.daysLate).toBe(0)
  })

  it('builds the paid-via subtext with, separators and no em dash', () => {
    const r = row({ id: '1', status: 'PAID', paymentMethod: 'ZELLE', paymentReference: 'GEORGIA LAWRENCE' })
    expect(r.subtext).toBe('Paid via Zelle, from “GEORGIA LAWRENCE”')
    expect(r.subtext).not.toMatch(/—/)
  })

  it('flags a draft due today or earlier as urgent, but never a sent one', () => {
    expect(row({ id: '1', status: 'DRAFT', dateDue: '2026-07-19T12:00:00Z' }).urgent).toBe(true)
    expect(row({ id: '2', status: 'DRAFT', dateDue: '2026-08-19T12:00:00Z' }).urgent).toBe(false)
    expect(row({ id: '3', status: 'SENT', dateDue: '2026-07-01T12:00:00Z' }).urgent).toBe(false)
  })
})

describe('clearing (a sub-state of Sent: Unpaid, never its own tab)', () => {
  it('keeps the row filed under Sent: Unpaid but relabels the pill', () => {
    const r = row({
      id: '1', status: 'SENT', dateDue: '2026-08-01T12:00:00Z', clearingSince: '2026-07-18T12:00:00Z',
    })
    expect(r.ledgerStatus).toBe('Sent: Unpaid')
    expect(r.clearing).toBe(true)
    // 18 Jul + 7 days
    expect(r.statusLabel).toBe('Clearing ~Jul 25')
  })

  it('still applies to a late invoice without hiding that it is late', () => {
    const r = row({ id: '1', status: 'SENT', dateDue: '2026-07-01T12:00:00Z', clearingSince: '2026-07-19T12:00:00Z' })
    expect(r.ledgerStatus).toBe('Payment late')
    expect(r.clearing).toBe(true)
    expect(r.daysLate).toBe(19)
  })

  it('never shows clearing on a paid invoice, even if the flag lingers', () => {
    const r = row({ id: '1', status: 'PAID', clearingSince: '2026-07-18T12:00:00Z' })
    expect(r.clearing).toBe(false)
    expect(r.statusLabel).toBe('Sent: Paid')
  })

  it('never shows clearing on a draft', () => {
    expect(row({ id: '1', status: 'DRAFT', clearingSince: '2026-07-18T12:00:00Z' }).clearing).toBe(false)
  })
})

describe('track only', () => {
  it('explains that no invoice is emailed', () => {
    expect(row({ id: '1', status: 'DRAFT', trackOnly: true }).subtext).toBe('Track only, client pays on their own')
  })

  it('does not override the paid-via line once the money is in', () => {
    const r = row({ id: '1', status: 'PAID', trackOnly: true, paymentMethod: 'ZELLE' })
    expect(r.subtext).toBe('Paid via Zelle')
  })
})

describe('deriveKind', () => {
  it('reads the type pill from billing type, and one-offs from a missing period', () => {
    expect(deriveKind(src({ id: '1', billingType: 'FLAT_RATE' }))).toBe('Flat rate')
    expect(deriveKind(src({ id: '2', billingType: 'PER_CLEAN' }))).toBe('Per clean')
    expect(deriveKind(src({ id: '3', billingType: 'FLAT_RATE', isOneOff: true }))).toBe('One-off')
  })
})

describe('sorting, tabs and counts', () => {
  const rows = [
    row({ id: '1', clientName: 'Zed Cleaning', status: 'PAID' }),
    row({ id: '2', clientName: 'Acme Corp', status: 'DRAFT' }),
    row({ id: '3', clientName: 'Modern Animal', status: 'SENT', dateDue: '2026-07-01T12:00:00Z' }),
  ]

  it('opens sorted alphabetically by client', () => {
    expect(sortRows(rows).map(r => r.clientName)).toEqual(['Acme Corp', 'Modern Animal', 'Zed Cleaning'])
  })

  it('filters by tab and counts every status', () => {
    expect(filterByTab(rows, 'All')).toHaveLength(3)
    expect(filterByTab(rows, 'To send').map(r => r.clientName)).toEqual(['Acme Corp'])
    const counts = tabCounts(rows)
    expect(counts).toMatchObject({ All: 3, 'To send': 1, 'Payment late': 1, 'Sent: Paid': 1, Scheduled: 0 })
  })
})

describe('computeStats', () => {
  it('splits collected, outstanding and late, and names the worst offender', () => {
    const rows = [
      row({ id: '1', clientName: 'Paid Co', status: 'PAID', totalAmount: 300 }),
      row({ id: '2', clientName: 'Waiting Co', status: 'SENT', totalAmount: 200, dateDue: '2026-08-01T12:00:00Z' }),
      row({ id: '3', clientName: 'Late A', status: 'SENT', totalAmount: 150, dateDue: '2026-07-12T12:00:00Z' }),
      row({ id: '4', clientName: 'Late B', status: 'SENT', totalAmount: 50, dateDue: '2026-07-01T12:00:00Z' }),
      row({ id: '5', clientName: 'Draft Co', status: 'DRAFT', totalAmount: 999 }),
    ]
    const s = computeStats(rows)
    expect(s.collected).toBe(300)
    // Billed counts what went out, not the $999 draft (finding #4).
    expect(s.billed).toBe(700)
    // Outstanding counts sent-but-unpaid AND late; drafts are excluded.
    expect(s.outstanding).toBe(400)
    expect(s.unpaidCount).toBe(3)
    expect(s.lateTotal).toBe(200)
    expect(s.lateClientCount).toBe(2)
    // Most days late wins, not the largest amount.
    expect(s.worstOffender).toMatchObject({ clientName: 'Late B', daysLate: 19 })
  })

  it('reports no worst offender when nobody is late', () => {
    expect(computeStats([row({ id: '1', status: 'PAID' })]).worstOffender).toBeNull()
  })
})

describe("billed externally (Josh 2026-08-25)", () => {
  const base = {
    id: "i1",
    invoiceNumber: "INV-1",
    clientName: "A&B Development",
    status: "DRAFT",
    totalAmount: 2000,
    dateDue: "2026-08-10",
    datePaid: null,
    scheduledSendAt: null,
    billingType: "FLAT_RATE",
    isOneOff: false,
    paymentMethod: null,
    paymentReference: null,
    clearingSince: null,
    trackOnly: false,
  }
  // Noon Pacific on the 19th · the kind of moment the app actually records
  // when someone marks an invoice billed. Midnight UTC was 5pm Pacific on the
  // 18th, so "Aug 19" was only ever right when read in UTC.
  const NOW = new Date("2026-08-25T12:00:00Z")

  it("leaves the to-send queue once marked", () => {
    const row = toLedgerRow({ ...base, externallyBilledAt: "2026-08-19T19:00:00Z" }, NOW)
    expect(row.ledgerStatus).toBe("Billed externally")
  })

  it("is still 'To send' until it is marked", () => {
    expect(toLedgerRow(base, NOW).ledgerStatus).toBe("To send")
  })

  it("is not called paid, being invoiced is not being paid", () => {
    const row = toLedgerRow({ ...base, externallyBilledAt: "2026-08-19T19:00:00Z" }, NOW)
    expect(row.ledgerStatus).not.toBe("Sent: Paid")
  })

  it("lets a real payment win over the mark", () => {
    const row = toLedgerRow(
      { ...base, status: "PAID", externallyBilledAt: "2026-08-19T19:00:00Z" },
      NOW,
    )
    expect(row.ledgerStatus).toBe("Sent: Paid")
  })

  it("says when it was billed, so it can be checked later", () => {
    const row = toLedgerRow({ ...base, externallyBilledAt: "2026-08-19T19:00:00Z" }, NOW)
    expect(row.subtext).toBe("Billed outside the app on Aug 19")
  })

  it("carries the note when one was left", () => {
    const row = toLedgerRow(
      { ...base, externallyBilledAt: "2026-08-19T19:00:00Z", externallyBilledNote: "QuickBooks #4471" },
      NOW,
    )
    expect(row.subtext).toBe("Billed outside the app on Aug 19, QuickBooks #4471")
  })

  it("never reads as overdue, nothing is owed through the app", () => {
    const row = toLedgerRow(
      { ...base, dateDue: "2026-07-01", externallyBilledAt: "2026-08-19T19:00:00Z" },
      NOW,
    )
    expect(row.ledgerStatus).toBe("Billed externally")
    expect(row.daysLate).toBe(0)
  })
})

describe('recorded payments on the ledger (checklist 6)', () => {
  it('a sent invoice with part of it paid says so, and what is still owed', () => {
    const r = row({ id: '1', status: 'SENT', totalAmount: 1000, dateDue: '2026-08-01T12:00:00Z', appliedAmount: 600 })
    expect(r).toMatchObject({ ledgerStatus: 'Sent: Unpaid', statusLabel: 'Partly paid', paid: 600, owed: 400 })
    expect(r.subtext).toBe('$600.00 received, $400.00 still owed')
  })

  it('a late one keeps its days late', () => {
    const r = row({ id: '1', status: 'SENT', totalAmount: 1000, dateDue: '2026-07-10T12:00:00Z', appliedAmount: 600 })
    expect(r).toMatchObject({ ledgerStatus: 'Payment late', statusLabel: 'Partly paid, 10d late', owed: 400 })
  })

  it('the totals count money that has arrived and what is still owed, not whole invoices', () => {
    const stats = computeStats([
      row({ id: '1', status: 'PAID', totalAmount: 500 }),
      row({ id: '2', status: 'SENT', totalAmount: 1000, dateDue: '2026-08-01T12:00:00Z', appliedAmount: 600 }),
      row({ id: '3', status: 'SENT', totalAmount: 300, dateDue: '2026-07-10T12:00:00Z' }),
      row({ id: '4', status: 'DRAFT', totalAmount: 250 }),
    ])
    expect(stats).toMatchObject({ collected: 1100, outstanding: 700, lateTotal: 300, unpaidCount: 2, billed: 1800 })
  })

  it('an invoice with no payments is unchanged', () => {
    const r = row({ id: '1', status: 'SENT', totalAmount: 1000, dateDue: '2026-08-01T12:00:00Z' })
    expect(r).toMatchObject({ statusLabel: 'Sent: Unpaid', paid: 0, owed: 1000, subtext: null })
  })
})
