import { describe, it, expect } from 'vitest'
import { monthFromQuery, scheduleRangeFromQuery } from '@/lib/chatgpt/tools'
import { handleMessage, SUPPORTED_VERSIONS } from '@/lib/chatgpt/mcp'
import { assertMayRun, isReadOnly, ReadOnlyViolation, readOnlyUser, runReadOnly } from '@/lib/read-only-context'

const TODAY = '2026-11-13'

describe('the month a question is about', () => {
  it.each([
    ['who owes us', '2026-11'],
    ['invoices for 2026-08', '2026-08'],
    ['last month', '2026-10'],
    ['next month', '2026-12'],
    ['October revenue', '2026-10'],
    ['oct revenue', '2026-10'],
    ['December schedule', '2026-12'],
    // A month named without a year is the most recent one.
    ['what did we bill in March', '2026-03'],
    ['March 2025 payments', '2025-03'],
  ])('%s -> %s', (q, month) => {
    expect(monthFromQuery(q, TODAY)).toBe(month)
  })

  it('in January, "December" is the one just past', () => {
    expect(monthFromQuery('December payments', '2027-01-05')).toBe('2026-12')
  })
})

describe('the days a schedule question is about', () => {
  it.each([
    ['today', { from: TODAY, to: TODAY }],
    ['tomorrow', { from: '2026-11-14', to: '2026-11-14' }],
    ['this week', { from: TODAY, to: '2026-11-19' }],
    ['next week', { from: '2026-11-20', to: '2026-11-26' }],
    ['schedule for December', { from: '2026-12-01', to: '2026-12-31' }],
    ['schedule', { from: '2026-11-01', to: '2026-11-30' }],
  ])('%s', (q, range) => {
    expect(scheduleRangeFromQuery(q, TODAY)).toEqual(range)
  })
})

describe('the connector protocol', () => {
  it('agrees a protocol version ChatGPT asks for, or offers the newest', async () => {
    const asked = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, 'https://x')
    expect(asked).toMatchObject({ result: { protocolVersion: '2025-03-26' } })
    const unknown = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } }, 'https://x')
    expect(unknown).toMatchObject({ result: { protocolVersion: SUPPORTED_VERSIONS[0] } })
  })

  it('does not answer notifications', async () => {
    expect(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'https://x')).toBeNull()
  })

  it('refuses what it does not know', async () => {
    expect(await handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/write' }, 'https://x')).toMatchObject({ error: { code: -32601 } })
    expect(await handleMessage({ id: 4, method: 'ping' } as never, 'https://x')).toMatchObject({ error: { code: -32600 } })
  })

  it('marks every tool read only', async () => {
    const r = (await handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/list' }, 'https://x')) as { result: { tools: { annotations: { readOnlyHint: boolean } }[] } }
    expect(r.result.tools.length).toBeGreaterThan(0)
    expect(r.result.tools.every(t => t.annotations.readOnlyHint)).toBe(true)
  })

  it('explains a bad month instead of failing', async () => {
    const r = (await handleMessage({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'invoices', arguments: { month: 'Nov' } } }, 'https://x')) as { result: { isError: boolean; content: { text: string }[] } }
    expect(r.result.isError).toBe(true)
    expect(r.result.content[0].text).toMatch(/YYYY-MM/)
  })
})

describe('the read-only context', () => {
  it('lets reads through and refuses every kind of write', async () => {
    await runReadOnly('test', async () => {
      expect(isReadOnly()).toBe(true)
      expect(readOnlyUser()).toMatchObject({ id: 'read-only-connector' })
      for (const op of ['findMany', 'findUnique', 'count', 'aggregate', 'groupBy', '$queryRaw']) expect(() => assertMayRun(op, 'Client')).not.toThrow()
      for (const op of ['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany', '$executeRaw', '$executeRawUnsafe', 'somethingNew']) {
        expect(() => assertMayRun(op, 'Client')).toThrow(ReadOnlyViolation)
      }
    })
  })

  it('ends with the work: nothing outside is read only', async () => {
    await runReadOnly('test', async () => {})
    expect(isReadOnly()).toBe(false)
    expect(readOnlyUser()).toBeNull()
    expect(() => assertMayRun('update', 'Client')).not.toThrow()
  })
})
