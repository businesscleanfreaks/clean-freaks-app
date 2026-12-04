import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'

vi.mock('next/cache', () => ({ revalidatePath: () => {}, revalidateTag: () => {} }))
// The real session check is kept on purpose. The screens get a real signed
// session; every connector call is made with none, as ChatGPT has none.
const jar = vi.hoisted(() => ({ session: null as string | null }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name === 'auth-session' && jar.session ? { name, value: jar.session } : undefined),
    set: () => {},
    delete: () => {},
  }),
}))

import { prisma } from '@/lib/db'
import { resetDb } from './db-helpers'
import { runReadOnly, ReadOnlyViolation } from '@/lib/read-only-context'
import { createConnectorKey, removeConnectorKey } from '@/lib/chatgpt/key'
import { createSessionToken } from '@/lib/auth'
import { POST as mcpPost, GET as mcpGet } from '@/app/api/mcp/[key]/route'
import { GET as dashboardRoute } from '@/app/api/dashboard/client-overview/route'
import { GET as invoicesRoute } from '@/app/api/invoices/overview/route'
import { GET as owedRoute } from '@/app/api/client-payments/owed/route'
import { GET as cleanersRoute } from '@/app/api/cleaners/data/route'
import { POST as recordPayment } from '@/app/api/client-payments/route'

/**
 * Josh's sign-off checklist, section 9, the ChatGPT lines (business rule 30):
 *   - ChatGPT reads everything: schedule, invoices, payments, cleaner pay, dashboard
 *   - ChatGPT can't change anything
 *   - ChatGPT never sees passwords, login keys or W-9s
 * Each `describe` is one line. The connector is driven the way ChatGPT drives
 * it: JSON-RPC messages POSTed to its address.
 */

const noon = (ymd: string) => new Date(`${ymd}T12:00:00.000Z`)

// Things that must never reach ChatGPT. Each is planted in the data below.
const SECRETS = {
  doorCode: 'DOOR-4321-SECRET',
  alarmCode: 'ALARM-9876-SECRET',
  passwordHash: '$2b$10$PASSWORDHASHSECRETPASSWORDHASHSECRET',
  gmailAppPassword: 'GMAIL-APP-PASSWORD-SECRET',
  cleanerTaxLast4: '6789',
  w9FileName: 'w9-maria-SECRET.pdf',
  cleanerEmail: 'maria.secret@example.com',
}

let address = ''
let rpcId = 0

beforeEach(async () => {
  jar.session = null
  vi.useRealTimers()
  await resetDb()
  await prisma.businessSettings.deleteMany()
  await prisma.emailSettings.deleteMany()
  await prisma.user.deleteMany()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-13T20:00:00.000Z')) // Nov 13, noon in Los Angeles
  address = (await createConnectorKey())
  await seed()
})
afterEach(() => {
  vi.useRealTimers()
})
afterAll(async () => {
  await prisma.$disconnect()
})

async function seed() {
  const maria = await prisma.subcontractor.create({
    data: { name: 'Maria Lopez', email: SECRETS.cleanerEmail, phone: '555-0100', taxIdType: 'SSN', taxIdLast4: SECRETS.cleanerTaxLast4, w9OnFile: true },
  })
  await prisma.subcontractorFile.create({
    data: { subcontractorId: maria.id, kind: 'w9', data: Buffer.from('%PDF w9'), mimeType: 'application/pdf', fileName: SECRETS.w9FileName },
  })
  const harbor = await prisma.client.create({ data: { name: 'Harbor Office', billingType: 'PER_CLEAN', cleanerPayType: 'PER_CLEAN' } })
  const loc = await prisma.location.create({
    data: {
      clientId: harbor.id, name: 'Harbor Office', address: '1 Harbor Way, Los Angeles, CA',
      accessInfo: `Door code ${SECRETS.doorCode}`, accessFields: { entry: SECRETS.doorCode, alarm: SECRETS.alarmCode },
    },
  })
  // A weekly schedule with no visits made yet: a screen would fill them in,
  // the connector must not.
  await prisma.schedule.create({
    data: {
      locationId: loc.id, subcontractorId: maria.id, frequency: 'WEEKLY', daysOfWeek: JSON.stringify([2]),
      timeType: 'SPECIFIC', startTime: '09:00', defaultClientRate: 150, defaultSubcontractorRate: 80,
      clientPayType: 'PER_CLEAN', subcontractorPayType: 'PER_CLEAN', startDate: noon('2026-11-17'),
    },
  })
  for (const [ymd, status] of [['2026-11-03', 'COMPLETED'], ['2026-11-10', 'COMPLETED'], ['2026-11-14', 'SCHEDULED']] as const) {
    await prisma.job.create({
      data: { locationId: loc.id, subcontractorId: maria.id, date: noon(ymd), startTime: '09:00', clientRate: 150, subcontractorRate: 80, status },
    })
  }
  await prisma.invoice.create({
    data: { clientId: harbor.id, invoiceNumber: 'CF-1001', totalAmount: 1000, status: 'SENT', dateCreated: noon('2026-11-01'), dateSent: noon('2026-11-01'), dateDue: noon('2026-11-05') },
  })
  const owner = await prisma.user.create({ data: { email: 'owner@example.com', name: 'Owner', passwordHash: SECRETS.passwordHash } })
  jar.session = createSessionToken(owner.id)
  await prisma.emailSettings.create({ data: { provider: 'gmail', gmailUser: 'office@example.com', gmailAppPassword: SECRETS.gmailAppPassword } })

  // A $600 Zelle payment against the $1,000 invoice, recorded the normal way.
  const res = await recordPayment(new Request('http://test', {
    method: 'POST',
    body: JSON.stringify({ clientId: harbor.id, amount: 600, invoiceIds: [(await prisma.invoice.findFirstOrThrow()).id], receivedOn: '2026-11-12', method: 'ZELLE', shortfall: 'short' }),
  }))
  expect(res.status).toBe(201)
}

/** One message to the connector, with no session, as ChatGPT sends it. */
async function rpc(method: string, params?: Record<string, unknown>, key = address) {
  const session = jar.session
  jar.session = null
  try {
    const res = await mcpPost(
      new Request(`https://app.test/api/mcp/${key}`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) }),
      { params: { key } },
    )
    return { status: res.status, body: res.status === 200 ? await res.json() : null }
  } finally {
    jar.session = session
  }
}
async function tool(name: string, args: Record<string, unknown> = {}) {
  const { status, body } = await rpc('tools/call', { name, arguments: args })
  expect(status).toBe(200)
  expect(body.result.isError, body.result.content?.[0]?.text).toBe(false)
  return body.result.structuredContent
}
const ALL_READS: [string, Record<string, unknown>][] = [
  ['dashboard', { month: '2026-11' }],
  ['schedule', { from: '2026-11-01', to: '2026-11-30' }],
  ['invoices', { month: '2026-11' }],
  ['payments', { month: '2026-11' }],
  ['who_owes', {}],
  ['cleaner_pay', { month: '2026-11' }],
  ['clients', {}],
]

describe('ChatGPT reads everything: schedule, invoices, payments, cleaner pay, dashboard', () => {
  it('connects the way ChatGPT does and lists only read-only tools', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'openai-mcp', version: '1' } })
    expect(init.status).toBe(200)
    expect(init.body.result.protocolVersion).toBe('2025-06-18')
    expect(init.body.result.capabilities.tools).toBeDefined()

    const list = await rpc('tools/list')
    const names = list.body.result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(expect.arrayContaining(['search', 'fetch', 'dashboard', 'schedule', 'invoices', 'payments', 'who_owes', 'cleaner_pay', 'clients']))
    for (const t of list.body.result.tools) {
      expect(t.annotations.readOnlyHint, t.name).toBe(true)
      expect(t.annotations.destructiveHint, t.name).toBe(false)
    }
  })

  it('reads each part of the app', async () => {
    const schedule = await tool('schedule', { from: '2026-11-01', to: '2026-11-30' })
    expect(schedule.visits.map((v: { date: string }) => v.date)).toEqual(['2026-11-03', '2026-11-10', '2026-11-14'])
    expect(schedule.visits[0]).toMatchObject({ client: 'Harbor Office', cleaner: 'Maria Lopez', clientCharge: 150, cleanerPay: 80, status: 'COMPLETED' })

    const invoices = await tool('invoices', { month: '2026-11' })
    expect(invoices.invoices[0]).toMatchObject({ invoiceNumber: 'CF-1001', client: 'Harbor Office', total: 1000, received: 600, owed: 400 })

    const payments = await tool('payments', { month: '2026-11' })
    expect(payments.payments).toEqual([
      expect.objectContaining({ client: 'Harbor Office', amount: 600, paidBy: 'Zelle', date: '2026-11-12', appliedTo: [expect.objectContaining({ invoiceNumber: 'CF-1001', amount: 600 })] }),
    ])

    const owes = await tool('who_owes')
    expect(owes.total).toBe(400)
    expect(owes.clients[0]).toMatchObject({ client: 'Harbor Office', owed: 400 })
    expect(owes.clients[0].invoices[0].daysLate).toBe(8)

    const pay = await tool('cleaner_pay', { month: '2026-11' })
    expect(pay.cleaners.map((c: { name: string }) => c.name)).toContain('Maria Lopez')

    const dash = await tool('dashboard', { month: '2026-11' })
    expect(dash.clients.map((c: { client: string }) => c.client)).toContain('Harbor Office')

    const clients = await tool('clients')
    expect(clients.clients[0]).toMatchObject({ client: 'Harbor Office', locations: [{ name: 'Harbor Office', address: '1 Harbor Way, Los Angeles, CA' }] })
  })

  it('reads the same numbers the screens show', async () => {
    // The screens first (they fill in schedule visits), then ChatGPT.
    const dashScreen = await (await dashboardRoute(new Request('http://test/dash?year=2026&month=10') as never)).json()
    const invScreen = await (await invoicesRoute(new Request('http://test/inv?period=2026-11'))).json()
    const owedScreen = await (await owedRoute()).json()
    const payScreen = await (await cleanersRoute(new Request('http://test/c?period=2026-11'))).json()

    const dash = await tool('dashboard', { month: '2026-11' })
    expect(dash.totals).toEqual({
      revenue: dashScreen.totals.periodRevenue, cleanerCost: dashScreen.totals.periodCleanerCost,
      profit: dashScreen.totals.periodProfit, visits: dashScreen.totals.periodJobCount,
    })
    const inv = await tool('invoices', { month: '2026-11' })
    expect(inv.totals).toMatchObject({ billed: invScreen.stats.billed, collected: invScreen.stats.collected, outstanding: invScreen.stats.outstanding })
    const owes = await tool('who_owes')
    expect(owes.total).toBe(owedScreen.total)
    const pay = await tool('cleaner_pay', { month: '2026-11' })
    expect(pay.totals.stillOwed).toBe(payScreen.totals.stillOwed)
  })

  it('finds reports with search and reads them with fetch, for deep research', async () => {
    const owes = await rpc('tools/call', { name: 'search', arguments: { query: 'who owes us money?' } })
    const hits = owes.body.result.structuredContent.results
    expect(hits.map((h: { id: string }) => h.id)).toContain('who-owes')
    expect(hits[0].url).toMatch(/^https:\/\/app\.test\//)

    const named = (await rpc('tools/call', { name: 'search', arguments: { query: 'Harbor invoices for October' } })).body.result.structuredContent.results
    const ids = named.map((h: { id: string }) => h.id)
    expect(ids).toContain('invoices:2026-10')
    expect(ids.some((id: string) => id.startsWith('client:'))).toBe(true)

    const clientDoc = (await rpc('tools/call', { name: 'fetch', arguments: { id: ids.find((id: string) => id.startsWith('client:')) } })).body.result.structuredContent
    const body = JSON.parse(clientDoc.text)
    expect(body.client).toBe('Harbor Office')
    expect(body.owes.total).toBe(400)
    expect(body.recentPayments[0]).toMatchObject({ amount: 600, paidBy: 'Zelle' })
  })
})

describe("ChatGPT can't change anything", () => {
  async function counts() {
    const [clients, locations, schedules, jobs, invoices, payments, subs, settings] = await Promise.all([
      prisma.client.count(), prisma.location.count(), prisma.schedule.count(), prisma.job.count(),
      prisma.invoice.count(), prisma.clientPayment.count(), prisma.subcontractor.count(), prisma.businessSettings.findFirst(),
    ])
    return { clients, locations, schedules, jobs, invoices, payments, subs, settings: { ...settings, connectorLastUsedAt: null, updatedAt: null } }
  }

  it('reading every part leaves every record as it was, even visits a screen would have filled in', async () => {
    const before = await counts()
    for (const [name, args] of ALL_READS) await tool(name, args)
    await rpc('tools/call', { name: 'search', arguments: { query: 'everything' } })
    expect(await counts()).toEqual(before)
  })

  it('refuses any write the connector could reach, from any code', async () => {
    await expect(runReadOnly('test', () => prisma.client.updateMany({ data: { name: 'Changed' } }))).rejects.toBeInstanceOf(ReadOnlyViolation)
    await expect(runReadOnly('test', () => prisma.invoice.deleteMany())).rejects.toBeInstanceOf(ReadOnlyViolation)
    await expect(runReadOnly('test', () => prisma.clientPayment.create({ data: { clientId: 'x', amount: 1, receivedAt: new Date(), method: 'ZELLE' } }))).rejects.toBeInstanceOf(ReadOnlyViolation)
    await expect(runReadOnly('test', () => prisma.$executeRawUnsafe('DELETE FROM "clients"'))).rejects.toBeInstanceOf(ReadOnlyViolation)

    // Even a write route run in the connector's context saves nothing.
    const harbor = await prisma.client.findFirstOrThrow()
    const inv = await prisma.invoice.findFirstOrThrow()
    const res = await runReadOnly('test', () => recordPayment(new Request('http://test', {
      method: 'POST', body: JSON.stringify({ clientId: harbor.id, amount: 400, invoiceIds: [inv.id], receivedOn: '2026-11-13', method: 'CHECK' }),
    })))
    expect(res.status).not.toBe(201)
    expect(await prisma.clientPayment.count()).toBe(1)
    expect((await prisma.invoice.findFirstOrThrow()).status).toBe('SENT')
  })

  it('has no tool that changes anything, and says so when asked for one', async () => {
    const r = await rpc('tools/call', { name: 'record_payment', arguments: { amount: 400 } })
    expect(r.body.error.message).toMatch(/no tool/i)
  })

  it('works only with the current address: a wrong, replaced or turned-off address gets nothing', async () => {
    expect((await rpc('ping', {}, 'cf_' + 'x'.repeat(43))).status).toBe(404)
    expect((await rpc('ping', {}, 'not-a-key')).status).toBe(404)

    const old = address
    address = await createConnectorKey()
    expect((await rpc('ping', {}, old)).status).toBe(404)
    expect((await rpc('ping')).status).toBe(200)

    await removeConnectorKey()
    expect((await rpc('ping')).status).toBe(404)
    expect((await mcpGet(new Request(`https://app.test/api/mcp/${address}`), { params: { key: address } })).status).toBe(404)
  })

  it('keeps only a fingerprint of the address key, never the key', async () => {
    const row = await prisma.businessSettings.findFirstOrThrow()
    expect(row.connectorKeyHash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(address)
  })
})

describe('ChatGPT never sees passwords, login keys, W-9s or door codes', () => {
  it('none of the planted secrets appears in anything the connector returns', async () => {
    const out: string[] = []
    out.push(JSON.stringify((await rpc('initialize', { protocolVersion: '2025-06-18' })).body))
    out.push(JSON.stringify((await rpc('tools/list')).body))
    for (const [name, args] of ALL_READS) out.push(JSON.stringify(await tool(name, args)))
    const search = (await rpc('tools/call', { name: 'search', arguments: { query: 'Harbor Maria cleaner pay schedule' } })).body.result.structuredContent
    out.push(JSON.stringify(search))
    for (const hit of search.results) {
      out.push(JSON.stringify((await rpc('tools/call', { name: 'fetch', arguments: { id: hit.id } })).body))
    }
    const all = out.join('\n')
    expect(all).toContain('Harbor Office') // it did read
    for (const [what, secret] of Object.entries(SECRETS)) expect(all, what).not.toContain(secret)
    for (const word of ['passwordHash', 'gmailAppPassword', 'resendApiKey', 'accessToken', 'refreshToken', 'accessInfo', 'accessFields', 'taxId', 'w9', 'connectorKey']) {
      expect(all, word).not.toContain(word)
    }
  })
})
