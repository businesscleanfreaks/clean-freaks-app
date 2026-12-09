/** Billing settings helpers */

import { startOfMonth } from 'date-fns'
import { businessNow } from './business-time'
import { prisma } from './db'

/**
 * The day the app took over billing and pay (business settings,
 * billingStartDate): work before it was billed and paid outside the app, so
 * it is never offered for an invoice or a cleaner payment.
 *
 * It used to be the 1st of the current month, so from the 1st last month's
 * unpaid cleaner pay and invoices vanished and could not be recorded (Dec 9).
 * shortcut: unset, it still falls back to that rolling 1st of the month
 * (Los Angeles); set it per database (practice Dec 1, 2026; live at go-live).
 */
export async function getBillingStartDate(): Promise<Date> {
  const row = await prisma.businessSettings.findUnique({
    where: { id: 'singleton' },
    select: { billingStartDate: true },
  })
  return row?.billingStartDate ?? startOfMonth(businessNow())
}
