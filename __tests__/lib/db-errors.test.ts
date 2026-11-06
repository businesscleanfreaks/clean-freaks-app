import { describe, it, expect, vi } from 'vitest'
import { isConnectionError, neverReachedDatabase, retryIfNeverSent, prismaErrorCode } from '@/lib/db-errors'
import { handleApiError } from '@/lib/api-error-handler'

function prismaError(name: string, code: string, message: string, key: 'code' | 'errorCode' = 'code') {
  const e = new Error(message) as Error & Record<string, string>
  e.name = name
  e[key] = code
  return e
}
const poolTimeout = () => prismaError('PrismaClientKnownRequestError', 'P2024',
  'Timed out fetching a new connection from the connection pool. (Current connection pool timeout: 10, connection limit: 1)')
const unreachable = () => prismaError('PrismaClientInitializationError', 'P1001', "Can't reach database server", 'errorCode')
const closed = () => prismaError('PrismaClientKnownRequestError', 'P1017', 'Server has closed the connection.')
const missingColumn = () => prismaError('PrismaClientKnownRequestError', 'P2022',
  'The column `clients.newField` does not exist in the current database.')

describe('connection errors (Settings 503 on practice)', () => {
  it('reads the code from request errors and start-up errors', () => {
    expect(prismaErrorCode(poolTimeout())).toBe('P2024')
    expect(prismaErrorCode(unreachable())).toBe('P1001')
    expect(prismaErrorCode(new Error('plain'))).toBeNull()
    expect(prismaErrorCode({ code: 'ENOTFOUND' })).toBeNull()
  })

  it('counts only Prisma connection codes, not any message with "database" in it', () => {
    expect(isConnectionError(poolTimeout())).toBe(true)
    expect(isConnectionError(unreachable())).toBe(true)
    expect(isConnectionError(closed())).toBe(true)
    expect(isConnectionError(missingColumn())).toBe(false)
    expect(isConnectionError(new Error('Lost connection to the printer'))).toBe(false)
  })

  it('retries only when the query never reached the database', () => {
    expect(neverReachedDatabase(poolTimeout())).toBe(true)
    expect(neverReachedDatabase(unreachable())).toBe(true)
    // The server closed the connection mid-query: it may have run, so no retry.
    expect(neverReachedDatabase(closed())).toBe(false)
    expect(neverReachedDatabase(missingColumn())).toBe(false)
  })
})

describe('running a query again once', () => {
  const noWait = async () => {}

  it('a query that found no free connection runs again and its answer is used', async () => {
    const run = vi.fn().mockRejectedValueOnce(poolTimeout()).mockResolvedValueOnce('settings')
    await expect(retryIfNeverSent(run, noWait)).resolves.toBe('settings')
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('a second failure is passed on, and there is no third try', async () => {
    const run = vi.fn().mockRejectedValue(poolTimeout())
    await expect(retryIfNeverSent(run, noWait)).rejects.toMatchObject({ code: 'P2024' })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('a save that may have reached the database is never repeated', async () => {
    const run = vi.fn().mockRejectedValue(closed())
    await expect(retryIfNeverSent(run, noWait)).rejects.toMatchObject({ code: 'P1017' })
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('a real error is not retried', async () => {
    const run = vi.fn().mockRejectedValue(missingColumn())
    await expect(retryIfNeverSent(run, noWait)).rejects.toMatchObject({ code: 'P2022' })
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe('what the screen is told', () => {
  it('a slow database is a 503 "try again"', async () => {
    const res = handleApiError(poolTimeout(), 'Failed to load team')
    expect(res.status).toBe(503)
    expect((await res.json()).error).toBe('The database did not answer in time. Please try again in a moment.')
  })

  it('a real database bug is a 500 with the page\'s own message, not Prisma\'s text', async () => {
    const res = handleApiError(missingColumn(), 'Failed to load team')
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('Failed to load team')
  })

  it('other errors are unchanged', async () => {
    expect(handleApiError(new Error('Unauthorized'), 'x').status).toBe(401)
    expect(handleApiError(new Error('Client not found'), 'x').status).toBe(404)
    const plain = handleApiError(new Error('Lost connection to the printer'), 'x')
    expect(plain.status).toBe(500)
    expect((await plain.json()).error).toBe('Lost connection to the printer')
  })
})
