/**
 * Record the one-off changes on future visits changed before the app tracked
 * them, so the next schedule edit keeps them.
 *
 *   npx tsx --env-file=.env scripts/backfill-visit-overrides.ts           # look only
 *   npx tsx --env-file=.env scripts/backfill-visit-overrides.ts --apply   # save
 *
 * Only touches future scheduled visits that have none recorded; safe to run
 * again. Prints the database host first, so it is clear which database is
 * being changed. See lib/visit-overrides-backfill.ts.
 */
import { PrismaClient } from '@prisma/client'
import { backfillVisitOverrides } from '../lib/visit-overrides-backfill'

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set. Pass --env-file=.env (or set it) first.')
  const apply = process.argv.includes('--apply')
  console.log(`Database: ${new URL(url).host}`)
  console.log(apply ? 'Saving one-off changes.' : 'Looking only. Nothing is saved. Add --apply to save.')

  const prisma = new PrismaClient()
  try {
    const rows = await backfillVisitOverrides(prisma, { apply })
    console.log(`\n${apply ? 'Recorded' : 'Would record'}: ${rows.length} visit(s)`)
    for (const row of rows) console.log(`  - ${row.date} · ${row.client} · ${row.place} · ${row.overrides.join(', ')}`)
  } finally {
    await prisma.$disconnect()
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
