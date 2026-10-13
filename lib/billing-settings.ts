/** Billing settings helpers */

import { startOfMonth } from 'date-fns'
import { businessNow } from './business-time'

/**
 * Returns the billing cycle start date.
 * Defaults to the 1st of the current month in Los Angeles (on a UTC server,
 * the last evening of a month already read as next month and dropped that
 * month's work from balances).
 */
export async function getBillingStartDate(): Promise<Date> {
  return startOfMonth(businessNow())
}
