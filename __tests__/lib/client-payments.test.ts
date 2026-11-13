import { describe, it, expect } from 'vitest'
import { daysLate, methodLabel, owedOn, planPayment, whoOwes, REFERENCE_LABELS, type OpenInvoice } from '@/lib/client-payments'

/**
 * Checklist 6 (client payments), the rules. The routes are tested against the
 * database in __tests__/integration/client-payments.test.ts.
 */

const inv = (id: string, total: number, applied = 0, due = '2026-11-10'): OpenInvoice => ({
  id, invoiceNumber: id.toUpperCase(), total, applied, dateDue: `${due}T12:00:00.000Z`, dateSent: '2026-11-01T12:00:00.000Z',
})

describe('what an invoice owes', () => {
  it('its total less what has been applied, never below zero', () => {
    expect(owedOn(inv('a', 1000))).toBe(1000)
    expect(owedOn(inv('a', 1000, 400))).toBe(600)
    expect(owedOn(inv('a', 1000, 1000))).toBe(0)
    expect(owedOn(inv('a', 1000, 1200))).toBe(0)
    expect(owedOn(inv('a', 0.3, 0.1))).toBe(0.2) // no floating-point crumbs
  })
})

describe('recording a payment', () => {
  it('full payment: the invoice owes nothing', () => {
    expect(planPayment(1000, [inv('a', 1000)])).toEqual({
      ok: true, fee: 0, stillOwed: 0, applications: [{ invoiceId: 'a', amount: 1000, fee: 0, owedAfter: 0 }],
    })
  })

  it('less than the invoice: asks whether it was short paid or a fee', () => {
    const plan = planPayment(970, [inv('a', 1000)])
    expect(plan).toMatchObject({ ok: false, needsChoice: true })
    expect((plan as { problem: string }).problem).toBe('That is $30.00 less than the invoice. Was it short paid, or paid in full with a fee taken out?')
  })

  it('short paid: the rest is still owed', () => {
    expect(planPayment(600, [inv('a', 1000)], 'short')).toEqual({
      ok: true, fee: 0, stillOwed: 400, applications: [{ invoiceId: 'a', amount: 600, fee: 0, owedAfter: 400 }],
    })
  })

  it('paid in full, the difference was a fee: nothing is owed and the fee is noted', () => {
    expect(planPayment(970, [inv('a', 1000)], 'fee')).toEqual({
      ok: true, fee: 30, stillOwed: 0, applications: [{ invoiceId: 'a', amount: 970, fee: 30, owedAfter: 0 }],
    })
  })

  it('one payment covering two invoices: each gets its own amount, oldest first', () => {
    const plan = planPayment(3000, [inv('newer', 1800, 0, '2026-11-20'), inv('older', 1200, 0, '2026-11-05')])
    expect(plan).toEqual({
      ok: true, fee: 0, stillOwed: 0,
      applications: [
        { invoiceId: 'older', amount: 1200, fee: 0, owedAfter: 0 },
        { invoiceId: 'newer', amount: 1800, fee: 0, owedAfter: 0 },
      ],
    })
  })

  it('two payments for one invoice: the second finishes what the first left', () => {
    const first = planPayment(400, [inv('a', 1000)], 'short')
    expect(first).toMatchObject({ ok: true, stillOwed: 600 })
    expect(planPayment(600, [inv('a', 1000, 400)])).toEqual({
      ok: true, fee: 0, stillOwed: 0, applications: [{ invoiceId: 'a', amount: 600, fee: 0, owedAfter: 0 }],
    })
  })

  it('short across two invoices: the older is paid, the newer keeps the rest; an untouched invoice is not recorded', () => {
    const plan = planPayment(1500, [inv('older', 1200, 0, '2026-11-05'), inv('newer', 1800, 0, '2026-11-20'), inv('last', 500, 0, '2026-11-25')], 'short')
    expect(plan).toEqual({
      ok: true, fee: 0, stillOwed: 2000,
      applications: [
        { invoiceId: 'older', amount: 1200, fee: 0, owedAfter: 0 },
        { invoiceId: 'newer', amount: 300, fee: 0, owedAfter: 1500 },
      ],
    })
  })

  it('more than is owed is refused, so money never disappears', () => {
    const plan = planPayment(1100, [inv('a', 1000)])
    expect(plan).toEqual({ ok: false, problem: 'That is $100.00 more than this invoice owes ($1,000.00). Pick another invoice too, or check the amount.' })
  })

  it('needs an amount and an invoice that still owes', () => {
    expect(planPayment(0, [inv('a', 1000)])).toMatchObject({ ok: false, problem: 'Enter the amount received.' })
    expect(planPayment(100, [inv('a', 1000, 1000)])).toMatchObject({ ok: false, problem: 'Pick at least one invoice that still owes money.' })
  })
})

describe('the "who owes us" list', () => {
  const today = new Date('2026-11-13T20:00:00.000Z')
  const of = (i: OpenInvoice, clientId: string, clientName: string) => ({ ...i, clientId, clientName })

  it("each client's amount is the sum of its unpaid invoices, most owed first; paid clients are not listed", () => {
    const list = whoOwes([
      of(inv('a1', 1000, 400, '2026-11-05'), 'a', 'Acme'),
      of(inv('a2', 500, 0, '2026-11-20'), 'a', 'Acme'),
      of(inv('b1', 2000, 0, '2026-11-12'), 'b', 'Bigco'),
      of(inv('c1', 750, 750), 'c', 'Paid Up Co'),
    ], today)
    expect(list.map(c => [c.clientName, c.owed])).toEqual([['Bigco', 2000], ['Acme', 1100]])
    expect(list[1].invoices).toEqual([
      { id: 'a1', invoiceNumber: 'A1', total: 1000, paid: 400, owed: 600, dateDue: '2026-11-05T12:00:00.000Z', daysLate: 8 },
      { id: 'a2', invoiceNumber: 'A2', total: 500, paid: 0, owed: 500, dateDue: '2026-11-20T12:00:00.000Z', daysLate: 0 },
    ])
  })

  it('counts days late by calendar day', () => {
    expect(daysLate('2026-11-12T12:00:00.000Z', today)).toBe(1)
    expect(daysLate('2026-11-13T12:00:00.000Z', today)).toBe(0)
    expect(daysLate(null, today)).toBe(0)
  })
})

describe('the proof that fits the way of paying (rule 24)', () => {
  it('asks for a check number for a check, not a Zelle number', () => {
    expect(REFERENCE_LABELS.CHECK).toBe('Check number')
    expect(REFERENCE_LABELS.ZELLE).toBe('Zelle confirmation number')
  })

  it('labels older records too', () => {
    expect(methodLabel('PORTAL')).toBe("Client's payment portal")
    expect(methodLabel('MANUAL')).toBe('Marked paid')
    expect(methodLabel(null)).toBe('Not recorded')
  })
})
