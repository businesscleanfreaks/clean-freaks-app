import { describe, expect, it, vi } from 'vitest'
import { buildRowMenu } from '@/components/invoices/row-overflow-menu'
import type { LedgerRow } from '@/lib/invoice-ledger'

const actions = {
  onViewHistory: vi.fn(), onMarkPaid: vi.fn(), onUndoPaid: vi.fn(), onToggleClearing: vi.fn(),
  onCancelSchedule: vi.fn(), onMarkExternallyBilled: vi.fn(), onUndoExternallyBilled: vi.fn(), onMarkBilledPortal: vi.fn(), onReview: vi.fn(),
}

describe('the invoice row menu', () => {
  it('offers billing through the client portal on an invoice still to send (week 3 item 10)', () => {
    const items = buildRowMenu({ ledgerStatus: 'To send', clearing: false } as LedgerRow, actions)
    const portal = items.find(i => i.label === 'Billed through their portal')
    expect(portal).toBeDefined()
    portal!.onSelect()
    expect(actions.onMarkBilledPortal).toHaveBeenCalled()
  })

  it('sends a row with no saved invoice to review first, since there is nothing to mark yet', () => {
    const items = buildRowMenu({ ledgerStatus: 'To send', clearing: false, pending: true } as unknown as LedgerRow, actions)
    const labels = items.map(i => i.label)
    expect(labels).not.toContain('Billed through their portal')
    expect(labels).not.toContain('Already billed outside the app')
    const review = items.find(i => i.label === 'Save it in review first')
    expect(review).toBeDefined()
    review!.onSelect()
    expect(actions.onReview).toHaveBeenCalled()
  })

  it('does not offer it once the invoice is sent', () => {
    const items = buildRowMenu({ ledgerStatus: 'Sent: Unpaid', clearing: false } as LedgerRow, actions)
    expect(items.map(i => i.label)).not.toContain('Billed through their portal')
  })
})
