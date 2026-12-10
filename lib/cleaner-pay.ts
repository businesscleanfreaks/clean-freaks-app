/**
 * What a cleaner is owed for visits: exactly what a payment of them records.
 *
 * Four screens worked it out with three calculators (review, Dec 8): To-do
 * and the cleaner-invoice check (buildSubcontractorPayLedger), the Cleaners
 * page and the cleaner's page (accountOwed), the payment (buildObligations).
 * Each was fed by its own query and remembered a different subset of the
 * rules, so the screens disagreed: the Cleaners page averaged two flat
 * services at one location into one month, read "any clean paid" as "the
 * month is paid", took break money by location; the invoice check left out
 * gas fees, split services and breaks. The $260 under on Nov 18 was one rule
 * missing from one copy.
 *
 * Now every screen asks this module, and it answers with the payment's own
 * obligations (lib/payment-obligations.ts): a flat-paid service owes its
 * month once per pay group (lib/pay-groups.ts), less any break reduction
 * (lib/pause-money.ts), unless that month is already paid; per-clean and
 * one-off work owes per visit; a cancelled visit owes its gas fee; add-ons
 * this cleaner did are paid on top. Visits before the billing start date
 * (lib/billing-settings.ts) were paid outside the app and owe nothing here.
 */
import { getBillingStartDate } from './billing-settings'
import { buildObligations, obligationsTotal, type PayableJob, type PaymentObligation } from './payment-obligations'
import { flatPayGroups, settledFlatMonths } from './pay-groups'
import { pauseMoneyFor, pauseMonth } from './pause-money-db'

/** The visit fields the pay rules read. */
export interface PayVisit {
  id: string
  date: Date
  status: string
  subcontractorId: string | null
  subcontractorRate: number
  subcontractorPaid: boolean
  cancellationFee: number | null
  scheduleId: string | null
  locationId: string
  location: { client: { cleanerPayType: string | null } }
  schedule?: { subcontractorPayType: string | null; subcontractorId: string | null } | null
  addOnServices?: Array<{ vendorId: string | null; subcontractorId: string | null; subcontractorRate: number }>
}

export interface CleanerPay {
  /** What a payment of these visits would record now: unpaid ones only, months already paid left out. */
  owed(visitIds: Iterable<string>): number
  /** The obligations behind `owed`. */
  obligations(visitIds: Iterable<string>): PaymentObligation[]
  /** The flat service a flat-paid visit's month belongs to (lib/pay-groups.ts), else null. */
  payGroup(visitId: string): string | null
}

type PayTypeVisit = Pick<PayVisit, 'subcontractorId' | 'schedule' | 'location'>

/**
 * A clean on a flat-paid service done by someone other than its usual cleaner.
 * Josh's rule: the substitute is paid the rate set on that clean, and the usual
 * cleaner's month is cut by their share (lib/pause-money-db.ts).
 */
export const isFlatSubstitute = (visit: PayTypeVisit) =>
  (visit.schedule?.subcontractorPayType ?? visit.location.client.cleanerPayType) === 'FLAT_RATE' &&
  !!visit.subcontractorId && !!visit.schedule?.subcontractorId && visit.subcontractorId !== visit.schedule.subcontractorId

/** How the cleaner is paid for a visit: its schedule's arrangement, else the client's; a substitute per clean. */
export const cleanerPayType = (visit: PayTypeVisit) =>
  isFlatSubstitute(visit) ? 'PER_CLEAN' : visit.schedule?.subcontractorPayType ?? visit.location.client.cleanerPayType ?? 'PER_CLEAN'

/** Add-ons on the visit that this cleaner did: not a vendor's, not another cleaner's. */
export const ownAddOnTotal = (visit: Pick<PayVisit, 'subcontractorId' | 'addOnServices'>) =>
  (visit.addOnServices ?? []).reduce(
    (sum, a) => (!a.vendorId && (!a.subcontractorId || a.subcontractorId === visit.subcontractorId) ? sum + (a.subcontractorRate || 0) : sum),
    0,
  )

const monthOf = (date: Date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`

export async function cleanerPay(visits: readonly PayVisit[]): Promise<CleanerPay> {
  const locationIds = [...new Set(visits.map(v => v.locationId))]
  const [billingStart, payGroupOf, pauseMoney] = await Promise.all([
    getBillingStartDate(),
    flatPayGroups(locationIds),
    pauseMoneyFor([...new Set(visits.map(v => monthOf(v.date)))].map(pauseMonth), { locationIds }),
  ])
  const settled = await settledFlatMonths([...payGroupOf.values()])

  const byId = new Map(visits.map(v => [v.id, v]))
  const payable = (v: PayVisit): PayableJob => ({
    id: v.id,
    date: v.date,
    scheduleId: v.scheduleId,
    subcontractorRate: v.subcontractorRate,
    subcontractorPayType: cleanerPayType(v),
    addOnTotal: ownAddOnTotal(v),
    payGroupId: (v.scheduleId && payGroupOf.get(v.scheduleId)) || null,
    status: v.status,
    cancellationFee: v.cancellationFee,
  })

  const obligations = (visitIds: Iterable<string>) => {
    const unpaid: PayableJob[] = []
    for (const id of new Set(visitIds)) {
      const v = byId.get(id)
      if (v && !v.subcontractorPaid && v.date >= billingStart) unpaid.push(payable(v))
    }
    return buildObligations(unpaid, pauseMoney.byPayGroup)
      .filter(o => !(o.kind === 'SCHEDULE_MONTH' && settled.has(`${o.scheduleId}:${o.period}`)))
  }
  return {
    obligations,
    owed: visitIds => obligationsTotal(obligations(visitIds)),
    payGroup: visitId => {
      const v = byId.get(visitId)
      return (v?.scheduleId && cleanerPayType(v) === 'FLAT_RATE' && payGroupOf.get(v.scheduleId)) || null
    },
  }
}
