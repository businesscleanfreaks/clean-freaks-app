/**
 * Give invoices made before coverage existed the record new invoices get, so
 * flat months they already billed stop showing as needing an invoice.
 *
 *   npx tsx --env-file=.env scripts/backfill-invoice-coverage.ts           # look only
 *   npx tsx --env-file=.env scripts/backfill-invoice-coverage.ts --apply   # save
 *
 * Only adds coverage to invoices that have none; safe to run again. Prints
 * the database host first, so it is clear which database is being changed.
 * See lib/invoice-coverage-backfill.ts.
 */
import { PrismaClient } from '@prisma/client'
import { backfillInvoiceCoverage } from '../lib/invoice-coverage-backfill'

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set. Pass --env-file=.env (or set it) first.')
  const apply = process.argv.includes('--apply')
  console.log(`Database: ${new URL(url).host}`)
  console.log(apply ? 'Saving coverage.' : 'Looking only. Nothing is saved. Add --apply to save.')

  const prisma = new PrismaClient()
  try {
    const result = await backfillInvoiceCoverage(prisma, { apply })
    console.log(`\n${apply ? 'Added' : 'Would add'}: ${result.added.length}`)
    for (const row of result.added) {
      console.log(`  - ${row.invoiceNumber} · ${row.client} · ${row.place} · ${row.coverage.month} · ${row.coverage.kind}`)
    }
    console.log(`Could not place: ${result.unresolved.length}`)
    for (const row of result.unresolved) console.log(`  - ${row.invoiceNumber} · ${row.client} · "${row.line}" · ${row.why}`)
  } finally {
    await prisma.$disconnect()
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
