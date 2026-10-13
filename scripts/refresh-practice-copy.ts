/**
 * Fill the practice copy's database with a fresh copy of the real data.
 *
 *   npx tsx scripts/refresh-practice-copy.ts           # check settings only
 *   npx tsx scripts/refresh-practice-copy.ts --apply   # copy and scrub
 *
 * Reads the real database from DATABASE_URL in .env (read only: a backup is
 * taken with pg_dump) and writes ONLY to PRACTICE_DATABASE_URL, which must be
 * in .env.practice.local (never committed). It refuses to run if the two point
 * at the same database. Then prisma/practice/scrub.sql makes sure nothing in
 * the copy can reach a real client, cleaner or outside account.
 *
 * Restoring the backup into the practice database is also the backup test
 * Josh asked for: if the copy opens and matches, the backup works.
 *
 * Needs Docker (it runs pg_dump and pg_restore from the postgres:17-alpine
 * image, which matches Supabase's server version or newer).
 */
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'

const POSTGRES_IMAGE = 'postgres:17-alpine'

function envFrom(file: string, key: string): string | undefined {
  try {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (match && match[1] === key) return match[2].replace(/^["']|["']$/g, '')
    }
  } catch {
    return undefined
  }
  return undefined
}

function hostOf(url: string) {
  const parsed = new URL(url)
  return `${parsed.hostname}:${parsed.port || 5432}/${parsed.pathname.slice(1)} as ${decodeURIComponent(parsed.username)}`
}

function docker(args: string[], input?: Buffer) {
  return execFileSync('docker', args, { input, maxBuffer: 1024 * 1024 * 1024 })
}

async function main() {
  const apply = process.argv.includes('--apply')
  const real = process.env.DATABASE_URL ?? envFrom('.env', 'DATABASE_URL')
  const practice = process.env.PRACTICE_DATABASE_URL ?? envFrom('.env.practice.local', 'PRACTICE_DATABASE_URL')
  if (!real) throw new Error('DATABASE_URL (the real database) is not set in .env.')
  if (!practice) throw new Error('PRACTICE_DATABASE_URL is not set. Put it in .env.practice.local.')

  const realHost = hostOf(real)
  const practiceHost = hostOf(practice)
  console.log(`Copy FROM (read only): ${realHost}`)
  console.log(`Copy TO (replaced):    ${practiceHost}`)
  if (realHost === practiceHost || new URL(real).username === new URL(practice).username) {
    throw new Error('The practice database is the real database. Refusing to touch it.')
  }
  if (!apply) {
    console.log('\nSettings look right. Nothing copied. Add --apply to copy and scrub.')
    return
  }

  {
    console.log('\n1/3 Taking a backup of the real data (pg_dump, read only)...')
    const dump = docker(['run', '--rm', POSTGRES_IMAGE, 'pg_dump', '--format=custom', '--no-owner', '--no-privileges', '--schema=public', real])
    console.log(`    ${(dump.length / 1024 / 1024).toFixed(1)} MB`)

    console.log('2/3 Restoring it into the practice database...')
    docker(['run', '--rm', '-i', POSTGRES_IMAGE, 'pg_restore', '--clean', '--if-exists', '--no-owner', '--no-privileges', '--single-transaction', '-d', practice], dump)

    console.log('3/3 Scrubbing (client emails, outside accounts, real sends)...')
    docker(['run', '--rm', '-i', POSTGRES_IMAGE, 'psql', '-v', 'ON_ERROR_STOP=1', '-q', practice], readFileSync('prisma/practice/scrub.sql'))

    const counts = docker(['run', '--rm', POSTGRES_IMAGE, 'psql', '-tA', practice, '-c',
      `select (select count(*) from clients) || ' clients, ' || (select count(*) from jobs) || ' visits, ' || (select count(*) from invoices) || ' invoices'`,
    ]).toString().trim()
    console.log(`\nPractice copy ready: ${counts}.`)
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
