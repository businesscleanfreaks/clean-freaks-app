/**
 * The ChatGPT connector's tools, and the search and fetch pair ChatGPT uses
 * for deep research (business rule 30, checklist 9).
 *
 * Every tool only reads (lib/chatgpt/data.ts). Each is marked read only for
 * ChatGPT, so it never asks to confirm a change, because there are none.
 */
import { prisma } from '../db'
import { runReadOnly } from '../read-only-context'
import { businessTodayKey } from '../business-time'
import { methodLabel } from '../client-payments'
import * as data from './data'

type Args = Record<string, unknown>
const text = (v: unknown) => (typeof v === 'string' ? v : undefined)

const MONTH = { type: 'string', description: 'Month as YYYY-MM. Leave out for this month.' } as const

export interface ToolDef {
  name: string
  title: string
  description: string
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties: false }
  run: (args: Args, origin: string) => Promise<unknown>
}

export const TOOLS: ToolDef[] = [
  {
    name: 'search',
    title: 'Search Clean Freaks',
    description:
      'Find Clean Freaks reports by what the question is about: the dashboard, the schedule, invoices, client payments, who owes us, cleaner pay, the client list, or one client by name. Mention a month ("November", "2026-10", "last month") to get that month. Returns ids to pass to fetch.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What you are looking for.' } }, required: ['query'], additionalProperties: false },
    run: (args, origin) => search(text(args.query) ?? '', origin),
  },
  {
    name: 'fetch',
    title: 'Read a Clean Freaks report',
    description: 'Read one report found with search, by its id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'The id from search.' } }, required: ['id'], additionalProperties: false },
    run: (args, origin) => fetchReport(text(args.id) ?? '', origin),
  },
  {
    name: 'dashboard',
    title: 'Dashboard',
    description: 'The dashboard for a month: revenue, cleaner cost, profit and visits, in total and for each client. A finished month is actual; this month and later months are projected.',
    inputSchema: { type: 'object', properties: { month: MONTH }, additionalProperties: false },
    run: args => data.dashboard(text(args.month)),
  },
  {
    name: 'schedule',
    title: 'Schedule',
    description: 'Every visit between two days (at most 62 days): date, time, client, location, cleaner, status, what the client is charged and what the cleaner is paid.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'First day as YYYY-MM-DD. Leave out for today.' },
        to: { type: 'string', description: 'Last day as YYYY-MM-DD. Leave out for the same day.' },
      },
      additionalProperties: false,
    },
    run: args => data.schedule(text(args.from), text(args.to)),
  },
  {
    name: 'invoices',
    title: 'Invoices',
    description: 'Invoices for a month with totals: billed, collected, outstanding and late, and for each invoice what was received and what is still owed.',
    inputSchema: { type: 'object', properties: { month: MONTH }, additionalProperties: false },
    run: args => data.invoices(text(args.month)),
  },
  {
    name: 'payments',
    title: 'Client payments',
    description: 'Client payments received in a month: amount, any fee taken out, how it was paid, and which invoices it paid.',
    inputSchema: { type: 'object', properties: { month: MONTH }, additionalProperties: false },
    run: args => data.payments(text(args.month)),
  },
  {
    name: 'who_owes',
    title: 'Who owes us',
    description: 'Every client that still owes money on a sent invoice, most owed first, with how many days late each invoice is.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => data.whoOwes(),
  },
  {
    name: 'cleaner_pay',
    title: 'Cleaner pay',
    description: 'Cleaner pay for a month: what each cleaner and vendor is owed, by account, what is ready to pay, and the payments made.',
    inputSchema: { type: 'object', properties: { month: MONTH }, additionalProperties: false },
    run: args => data.cleanerPay(text(args.month)),
  },
  {
    name: 'clients',
    title: 'Clients',
    description: 'Every client: status (recurring, paused, trial, one-off, ended), schedule, rate, cleaner, locations, next and last visit, and this month\'s money.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    run: () => data.clients(),
  },
]

// ---------------------------------------------------------------------------
// search and fetch

const MONTH_NAMES = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

/** The month a question is about, as YYYY-MM. Defaults to this month. */
export function monthFromQuery(query: string, todayKey = businessTodayKey()): string {
  const q = query.toLowerCase()
  const exact = q.match(/\b(20\d\d)-(0[1-9]|1[0-2])\b/)
  if (exact) return `${exact[1]}-${exact[2]}`
  const [ty, tm] = todayKey.split('-').map(Number)
  const shift = (by: number) => {
    const d = new Date(Date.UTC(ty, tm - 1 + by, 1))
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  }
  if (/\blast month\b|\bprevious month\b/.test(q)) return shift(-1)
  if (/\bnext month\b/.test(q)) return shift(1)
  for (let i = 0; i < 12; i++) {
    const name = MONTH_NAMES[i]
    const m = q.match(new RegExp(`\\b(?:${name}|${name.slice(0, 3)})\\b(?:\\s+(20\\d\\d))?`))
    if (!m) continue
    // A month named without a year is the most recent one, not one ahead.
    const year = m[1] ? Number(m[1]) : i + 1 > tm + 1 ? ty - 1 : ty
    return `${year}-${String(i + 1).padStart(2, '0')}`
  }
  return shift(0)
}

const REPORT_WORDS: Record<string, string[]> = {
  dashboard: ['dashboard', 'revenue', 'profit', 'money', 'income', 'cost', 'costs', 'earn', 'earned', 'margin', 'total', 'totals', 'overview', 'summary'],
  schedule: ['schedule', 'visit', 'visits', 'clean', 'cleans', 'cleaning', 'calendar', 'today', 'tomorrow', 'week', 'booked', 'skipped', 'cancelled'],
  invoices: ['invoice', 'invoices', 'billed', 'bill', 'billing', 'collected', 'outstanding', 'late', 'overdue', 'unpaid', 'due'],
  payments: ['payment', 'payments', 'paid', 'received', 'zelle', 'check', 'ach', 'quickbooks', 'melio', 'portal', 'fee', 'fees', 'deposit'],
  'who-owes': ['owe', 'owes', 'owed', 'owing', 'outstanding', 'late', 'overdue', 'unpaid', 'collect', 'chase', 'balance'],
  'cleaner-pay': ['cleaner', 'cleaners', 'payroll', 'payout', 'payouts', 'vendor', 'vendors', 'subcontractor', 'subcontractors', 'wages', 'pay'],
  clients: ['client', 'clients', 'customer', 'customers', 'account', 'accounts', 'active', 'paused', 'trial', 'list', 'ended'],
}

function monthLabel(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return `${MONTH_NAMES[m - 1][0].toUpperCase()}${MONTH_NAMES[m - 1].slice(1)} ${y}`
}
function lastDayOf(month: string): string {
  const [y, m] = month.split('-').map(Number)
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
}
function addDays(key: string, by: number): string {
  const d = new Date(`${key}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + by)
  return d.toISOString().slice(0, 10)
}

/** The days a schedule question is about. */
export function scheduleRangeFromQuery(query: string, todayKey = businessTodayKey()): { from: string; to: string } {
  const q = query.toLowerCase()
  if (/\btoday\b/.test(q)) return { from: todayKey, to: todayKey }
  if (/\btomorrow\b/.test(q)) return { from: addDays(todayKey, 1), to: addDays(todayKey, 1) }
  if (/\bnext week\b/.test(q)) return { from: addDays(todayKey, 7), to: addDays(todayKey, 13) }
  if (/\bthis week\b|\bweek\b/.test(q)) return { from: todayKey, to: addDays(todayKey, 6) }
  const month = monthFromQuery(query, todayKey)
  return { from: `${month}-01`, to: lastDayOf(month) }
}

interface Hit { id: string; title: string; url: string }

function reportHit(kind: string, query: string, origin: string): Hit {
  const month = monthFromQuery(query)
  switch (kind) {
    case 'dashboard': return { id: `dashboard:${month}`, title: `Dashboard, ${monthLabel(month)}`, url: `${origin}/` }
    case 'invoices': return { id: `invoices:${month}`, title: `Invoices, ${monthLabel(month)}`, url: `${origin}/invoices` }
    case 'payments': return { id: `payments:${month}`, title: `Client payments, ${monthLabel(month)}`, url: `${origin}/invoices` }
    case 'cleaner-pay': return { id: `cleaner-pay:${month}`, title: `Cleaner pay, ${monthLabel(month)}`, url: `${origin}/cleaners` }
    case 'who-owes': return { id: 'who-owes', title: 'Who owes us', url: `${origin}/invoices/owed` }
    case 'clients': return { id: 'clients', title: 'All clients', url: `${origin}/clients` }
    default: {
      const { from, to } = scheduleRangeFromQuery(query)
      return { id: `schedule:${from}:${to}`, title: from === to ? `Schedule, ${from}` : `Schedule, ${from} to ${to}`, url: `${origin}/calendar` }
    }
  }
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean)

export async function search(query: string, origin: string): Promise<{ results: Hit[] }> {
  const asked = new Set(words(query))
  const hits: Hit[] = []

  // A client named in the question.
  const clients = await runReadOnly(data.CONNECTOR_NAME, () => prisma.client.findMany({ select: { id: true, name: true } }))
  const q = query.toLowerCase()
  for (const c of clients) {
    const name = c.name.toLowerCase()
    const named = q.includes(name) || words(name).filter(w => w.length >= 4).some(w => asked.has(w))
    if (named) hits.push({ id: `client:${c.id}`, title: c.name, url: `${origin}/clients/${c.id}` })
  }

  const kinds = Object.entries(REPORT_WORDS).filter(([, list]) => list.some(w => asked.has(w))).map(([kind]) => kind)
  // Nothing recognised: offer every report, and let ChatGPT pick.
  const offer = kinds.length || hits.length ? kinds : Object.keys(REPORT_WORDS)
  for (const kind of offer) hits.push(reportHit(kind, query, origin))
  return { results: hits.slice(0, 20) }
}

export interface Report { id: string; title: string; text: string; url: string; metadata: Record<string, string> }

export async function fetchReport(id: string, origin: string): Promise<Report> {
  const [kind, a, b] = id.split(':')
  const out = (title: string, url: string, body: unknown): Report => ({
    id,
    title,
    url,
    text: JSON.stringify(body, null, 1),
    metadata: { source: 'Clean Freaks app (read only)', asOf: businessTodayKey() },
  })
  switch (kind) {
    case 'dashboard': return out(`Dashboard, ${monthLabel(data.monthOrThis(a))}`, `${origin}/`, await data.dashboard(a))
    case 'invoices': return out(`Invoices, ${monthLabel(data.monthOrThis(a))}`, `${origin}/invoices`, await data.invoices(a))
    case 'payments': return out(`Client payments, ${monthLabel(data.monthOrThis(a))}`, `${origin}/invoices`, await data.payments(a))
    case 'cleaner-pay': return out(`Cleaner pay, ${monthLabel(data.monthOrThis(a))}`, `${origin}/cleaners`, await data.cleanerPay(a))
    case 'schedule': return out(`Schedule, ${a} to ${b ?? a}`, `${origin}/calendar`, await data.schedule(a, b))
    case 'who-owes': return out('Who owes us', `${origin}/invoices/owed`, await data.whoOwes())
    case 'clients': return out('All clients', `${origin}/clients`, await data.clients())
    case 'client': return out('Client', `${origin}/clients/${a}`, await clientReport(a))
    default: throw new data.ConnectorInputError(`There is no report "${id}". Use search to find one.`)
  }
}

/** One client: the list entry, what they owe, and their last payments. */
async function clientReport(clientId: string) {
  const all = await data.clients()
  const client = all.clients.find(c => c.id === clientId)
  if (!client) throw new data.ConnectorInputError('There is no client with that id.')
  const owing = (await data.whoOwes()).clients.find(c => c.client === client.client) ?? null
  const recent = await runReadOnly(data.CONNECTOR_NAME, () => prisma.clientPayment.findMany({
    where: { clientId },
    orderBy: { receivedAt: 'desc' },
    take: 12,
    select: { amount: true, fee: true, receivedAt: true, method: true, applications: { select: { amount: true, invoice: { select: { invoiceNumber: true } } } } },
  }))
  return {
    ...client,
    owes: owing ? { total: owing.owed, invoices: owing.invoices } : { total: 0, invoices: [] },
    recentPayments: recent.map(p => ({
      date: p.receivedAt.toISOString().slice(0, 10),
      amount: p.amount,
      fee: p.fee,
      paidBy: methodLabel(p.method),
      appliedTo: p.applications.map(x => ({ invoiceNumber: x.invoice.invoiceNumber, amount: x.amount })),
    })),
  }
}
