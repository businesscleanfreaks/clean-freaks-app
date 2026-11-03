/**
 * Does every screen agree? For one month, each client's money as the
 * Dashboard, the Clients list, the client profile, the invoice review and the
 * Cleaners page each show it, side by side, with Josh's own sheet when given.
 *
 *   DATABASE_URL=<db> AUDIT_MONTH=2026-10 [AUDIT_SHEET=<months.json>] \
 *     npx vitest run --config vitest.audit.config.ts
 *
 * Calls the screens' own routes (sign-in stubbed, as the integration tests
 * do) and the same display helpers the pages use, so a figure here is the
 * figure on screen. Run it on a copy: the invoice review fills in missing
 * visits for the month as it reads, the same as opening that page does.
 */
import { describe, it, vi } from 'vitest'

vi.mock('@/lib/auth', () => ({
  requireAuth: async () => ({ id: 'audit', email: 'audit@practice.invalid', name: 'Audit' }),
}))
vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))

import { readFileSync, writeFileSync } from 'fs'
import { prisma } from '@/lib/db'
import { GET as dashboardOverview } from '@/app/api/dashboard/client-overview/route'
import { GET as dashboardOperations } from '@/app/api/dashboard/operations/route'
import { GET as clientsData } from '@/app/api/clients/data/route'
import { GET as clientDetail } from '@/app/api/clients/[id]/route'
import { GET as invoiceCandidates } from '@/app/api/invoices/candidates/route'
import { GET as cleanersData } from '@/app/api/cleaners/data/route'
import { GET as payablesData } from '@/app/api/payables/data/route'
import { clientListDisplay, deriveClientStatus } from '@/lib/client-listing'
import { headerFigures, monthMoneyFrom } from '@/lib/client-profile'
import { businessNow } from '@/lib/business-time'

const MONTH = process.env.AUDIT_MONTH ?? '2026-10'
const [YEAR, MON] = MONTH.split('-').map(Number)
const LAST_DAY = new Date(Date.UTC(YEAR, MON, 0)).getUTCDate()
const OUT = process.env.AUDIT_OUT

const get = async (handler: (req: any, ctx: any) => Promise<Response>, url: string, params?: object) => {
  // A dropped connection to a far-away database is retried; anything else is a finding.
  for (let attempt = 1; ; attempt++) {
    const res = await handler(new Request(`http://audit.local${url}`), (params ? { params } : {}) as never)
    if (res.ok) return res.json()
    const body = await res.text()
    if (attempt < 4 && /reach database|connection|DATABASE_ERROR/i.test(body)) {
      await new Promise(r => setTimeout(r, 3000 * attempt))
      continue
    }
    throw new Error(`${url}: ${res.status} ${body.slice(0, 300)}`)
  }
}

const round = (n: number) => Math.round(n * 100) / 100

interface Row {
  client: string
  sheetBilled?: number
  sheetCleaner?: number
  dashboard?: number
  dashboardCleaner?: number
  list?: string
  profile?: string
  invoices?: string
  invoiceTotal?: number
  cleanersOwed?: number
  cleanersRows?: number
}

describe(`cross-screen audit ${MONTH}`, () => {
  it('compares every client', async () => {
    const today = businessNow()
    const rows = new Map<string, Row>()
    const row = (name: string) => {
      if (!rows.has(name)) rows.set(name, { client: name })
      return rows.get(name)!
    }

    // Josh's sheet. Several sheet rows can be one client (sites, services).
    if (process.env.AUDIT_SHEET) {
      const sheet = JSON.parse(readFileSync(process.env.AUDIT_SHEET, 'utf8'))[MONTH] ?? []
      const alias: Record<string, string> = JSON.parse(process.env.AUDIT_ALIASES ?? '{}')
      for (const r of sheet) {
        const raw = String(r['Client']).trim()
        const name = alias[raw] ?? raw.replace(/\s*\((Beverly Hills|DTLA|Floors Only|Full Facility)\)$/, '').replace(/: Location \d$/, '')
        const billed = Number(r['Billed'])
        if (!Number.isFinite(billed)) continue
        const x = row(name)
        x.sheetBilled = round((x.sheetBilled ?? 0) + billed)
        x.sheetCleaner = round((x.sheetCleaner ?? 0) + (Number(r['Cleaner $']) || 0))
      }
    }

    // The dashboard's month is 0-based, as the page sends it.
    const dash = await get(dashboardOverview, `/api/dashboard/client-overview?year=${YEAR}&month=${MON - 1}`)
    for (const c of dash.clients) {
      const x = row(c.name)
      x.dashboard = round(c.periodRevenue)
      x.dashboardCleaner = round(c.periodCleanerCost)
    }

    const list = await get(clientsData, '/api/clients/data')
    for (const c of list) {
      const shown = clientListDisplay(c.listing.facts, today, c.listing.month)
      row(c.name).list = `${shown.status} ${shown.money}`
      const detail = await get(clientDetail, `/api/clients/${c.id}`, { id: c.id })
      if (detail.listing) {
        const status = deriveClientStatus(detail.listing.facts, today)
        const f = headerFigures(status, detail.listing.facts, monthMoneyFrom(detail.listing.month))
        row(c.name).profile = `${f.label} ${f.value}`
      }
    }

    const pad = (n: number) => String(n).padStart(2, '0')
    const inv = await get(invoiceCandidates, `/api/invoices/candidates?start=${MONTH}-01&end=${MONTH}-${pad(LAST_DAY)}`)
    for (const c of inv.candidates) {
      const x = row(c.clientName)
      x.invoiceTotal = round((x.invoiceTotal ?? 0) + c.total)
      x.invoices = x.invoices ? `${x.invoices} + ${round(c.total)}` : `${round(c.total)}`
    }

    const pay = await get(cleanersData, `/api/cleaners/data?period=${MONTH}`)
    const payeeMismatch: string[] = []
    for (const p of [...pay.cleaners, ...pay.vendors]) {
      let rowsTotal = 0
      for (const a of p.accounts) {
        const x = row(a.clientName)
        x.cleanersOwed = round((x.cleanersOwed ?? 0) + (a.owed ?? a.jobs.filter((j: any) => !j.paid).reduce((s: number, j: any) => s + j.amount, 0)))
        // What the expanded row prints (components/cleaners/cleaners-table.tsx):
        // the account's owed figure for cleaners, its unpaid work for vendors.
        const shown = a.owed ?? a.jobs.filter((j: any) => !j.paid).reduce((s: number, j: any) => s + j.amount, 0)
        x.cleanersRows = round((x.cleanersRows ?? 0) + shown)
        rowsTotal += shown
      }
      // The rows under a cleaner add up to the header beside the name.
      const header = round(p.readyNow + p.stillOwed - (p.supplies?.total ?? 0))
      if (Math.abs(round(rowsTotal) - header) > 0.5) payeeMismatch.push(`${p.name}: rows ${round(rowsTotal)} vs header ${header}`)
    }

    const num = (n?: number) => (n == null ? '-' : String(n))
    const lines = [...rows.values()]
      .sort((a, b) => a.client.localeCompare(b.client))
      .map(r => {
        const flags: string[] = []
        if (r.sheetBilled != null && r.dashboard != null && Math.abs(r.sheetBilled - r.dashboard) > 0.5) flags.push('dash≠sheet')
        if (r.dashboard != null && r.invoiceTotal != null && Math.abs(r.dashboard - r.invoiceTotal) > 0.5) flags.push('invoice≠dash')
        // The figure each screen shows, as a number ("–" is nothing this month).
        const shownAmount = (text?: string) => {
          const m = text?.match(/-?\$[\d,]+(\.\d+)?$/)
          return m ? Number(m[0].replace(/[$,]/g, '')) : null
        }
        const listAmount = shownAmount(r.list)
        const profileAmount = shownAmount(r.profile)
        const agrees = (shown: number | null) =>
          r.dashboard == null || (shown == null ? r.dashboard === 0 : Math.abs(shown - r.dashboard) < 1)
        if (r.profile && !agrees(profileAmount)) flags.push('profile≠dash')
        if (r.list && !agrees(listAmount)) flags.push('list≠dash')
        if (r.list && r.profile && (listAmount == null) !== (profileAmount == null)) flags.push('list≠profile')
        if (r.cleanersOwed != null && r.cleanersRows != null && Math.abs(r.cleanersOwed - r.cleanersRows) > 0.5) flags.push('pay rows≠owed')
        if (r.sheetCleaner != null && r.dashboardCleaner != null && Math.abs(r.sheetCleaner - r.dashboardCleaner) > 0.5) flags.push('pay≠sheet')
        return [r.client, num(r.sheetBilled), num(r.dashboard), r.list ?? '-', r.profile ?? '-', r.invoices ?? '-', num(r.sheetCleaner), num(r.dashboardCleaner), num(r.cleanersOwed), num(r.cleanersRows), flags.join(' ')].join('\t')
      })
    const head = ['client', 'sheet', 'dashboard', 'list', 'profile', 'invoices', 'sheet pay', 'dash pay', 'cleaners owed', 'cleaners rows', 'flags'].join('\t')

    // The dashboard's special-cleans cards.
    const ops = await get(dashboardOperations, `/api/dashboard/operations?year=${YEAR}&month=${MON - 1}`)
    // Cleaner pay as each screen totals it (Josh, Oct 27: three different numbers).
    const todo = await get(payablesData, `/api/payables/data?period=${MONTH}`)
    const sum = (xs: number[]) => round(xs.reduce((a, b) => a + b, 0))
    const payTotals = [
      '',
      'CLEANER PAY TOTALS',
      `Dashboard month (all cleans, done or not)	${sum(dash.clients.filter(Boolean).map((c: any) => c.periodCleanerCost))}`,
      `Dashboard revenue	${sum(dash.clients.filter(Boolean).map((c: any) => c.periodRevenue))}`,
      `To-do (payables, cleaners + vendors)	${round((todo.totals?.cleaners?.total ?? 0) + (todo.totals?.vendors?.total ?? 0))}`,
      `Cleaners page (ready + still owed)	${round(pay.totals.readyNow + pay.totals.stillOwed)}`,
    ]
    // Every running schedule has visits as far ahead as the nightly job keeps
    // them (this month and the next two). Josh, Oct 27: All Souls and 1440
    // had nothing after Oct 31.
    const now = businessNow()
    const horizon = new Date(Date.UTC(now.getFullYear(), now.getMonth() + 3, 0, 12))
    const running = await prisma.schedule.findMany({
      where: { isActive: true, OR: [{ endDate: null }, { endDate: { gte: horizon } }], pauseFrom: null, location: { client: { isActive: true } } },
      select: { id: true, location: { select: { name: true, client: { select: { name: true } } } } },
    })
    const lastVisits = await prisma.job.groupBy({
      by: ['scheduleId'], where: { scheduleId: { in: running.map(s => s.id) } }, _max: { date: true },
    })
    const lastOf = new Map(lastVisits.map(l => [l.scheduleId, l._max.date]))
    const short: string[] = []
    for (const s of running) {
      const lastDay = lastOf.get(s.id) ?? null
      // A month's worth of slack: a monthly clean may fall early in the last month.
      if (!lastDay || lastDay.getTime() < horizon.getTime() - 31 * 86400000) {
        short.push(`${s.location.client.name} · ${s.location.name}: last visit ${lastDay ? lastDay.toISOString().slice(0, 10) : 'none'}`)
      }
    }
    const horizonLines = [
      '',
      `VISITS AHEAD (running schedules through ${horizon.toISOString().slice(0, 10)})`,
      ...(short.length ? short : [`all ${running.length} running schedules have visits that far ahead`]),
    ]
    const cards = [
      ...payTotals,
      ...horizonLines,
      '',
      'CLEANERS PAGE: ROWS VS HEADER',
      ...(payeeMismatch.length ? payeeMismatch : ['every cleaner: rows add up to the header']),
      '',
      'TRIALS & FIRST CLEANS',
      ...ops.trials.map((t: any) => `${t.clientName}\t${t.kind}\t${t.detail}`),
      'ONE-OFF CLEANS',
      ...ops.oneOffs.map((o: any) => `${o.clientName}\t${JSON.stringify(o).slice(0, 200)}`),
    ]
    const text = [head, ...lines, ...cards].join('\n')
    if (OUT) writeFileSync(OUT, text)
    else console.log(text)
    await prisma.$disconnect()
  })
})
