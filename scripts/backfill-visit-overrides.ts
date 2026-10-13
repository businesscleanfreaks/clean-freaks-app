/**
 * Record the one-off changes on future visits changed before the app tracked
 * them, so the next schedule edit keeps them. Also lists stray visits: ones on
 * days their schedule never produces that no move explains (built by older
 * versions of the app), for the cleanup list.
 *
 *   npx tsx --env-file=.env scripts/backfill-visit-overrides.ts           # look only
 *   npx tsx --env-file=.env scripts/backfill-visit-overrides.ts --apply   # save
 *   ... --strays-since=2026-09-01                                          # stray report from a date
 *
 * Only touches future scheduled visits that have none recorded; safe to run
 * again. Never removes anything. Prints the database host first, so it is
 * clear which database is being changed. See lib/visit-overrides-backfill.ts.
 */
import { PrismaClient } from '@prisma/client'
import { backfillVisitOverrides, findStrayVisits } from '../lib/visit-overrides-backfill'

async function main() {
  const url = process.env.DATABASE_URL
  if (!url) throw new Error('DATABASE_URL is not set. Pass --env-file=.env (or set it) first.')
  const apply = process.argv.includes('--apply')
  const sinceArg = process.argv.find(arg => arg.startsWith('--strays-since='))?.split('=')[1] ?? '2026-09-01'
  console.log(`Database: ${new URL(url).host}`)
  console.log(apply ? 'Saving one-off changes.' : 'Looking only. Nothing is saved. Add --apply to save.')

  const prisma = new PrismaClient()
  try {
    const { rows } = await backfillVisitOverrides(prisma, { apply })
    console.log(`\n${apply ? 'Recorded' : 'Would record'}: ${rows.length} visit(s) with one-off changes`)
    for (const row of rows) console.log(`  - ${row.date} · ${row.client} · ${row.place} · ${row.overrides.join(', ')}`)

    const strays = await findStrayVisits(prisma, { since: new Date(`${sinceArg}T00:00:00.000Z`) })
    console.log(`\nStray visits since ${sinceArg} (not on the schedule, no move recorded): ${strays.length}`)
    for (const row of strays) console.log(`  - ${row.date} · ${row.client} · ${row.place} · ${row.status.toLowerCase()}`)
  } finally {
    await prisma.$disconnect()
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
