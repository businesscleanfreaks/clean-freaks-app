/**
 * Telling "the database didn't answer" apart from a real error.
 *
 * Settings on the practice copy showed "Database connection error" (Josh,
 * Nov 6). The practice copy runs with one database connection per server,
 * so when a page asks for several things at once and the database is slow
 * (it was being reloaded), a request can wait more than 10 seconds for the
 * connection and Prisma gives up with P2024. That is not a bug in the page,
 * and running the query again a moment later works.
 *
 * Two rules here:
 * - Only Prisma's connection codes count as a connection error. The old check
 *   matched any message with "database" or "connection" in it, so a real bug
 *   ("column does not exist in the current database") was shown as "try again".
 * - A query is retried once only when it never reached the database (no free
 *   connection, server not reachable), so nothing can be saved twice.
 *
 * Pure.
 */

/** Prisma codes meaning the database could not be reached or answered too slowly. */
const CONNECTION_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024'])

/** Of those, the ones where the query was never sent, so a retry is safe. */
const NEVER_SENT_CODES = new Set(['P1001', 'P1002', 'P2024'])

/** The Prisma error code on an error (request errors use `code`, start-up errors `errorCode`). */
export function prismaErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const e = error as { code?: unknown; errorCode?: unknown }
  const code = typeof e.code === 'string' ? e.code : typeof e.errorCode === 'string' ? e.errorCode : null
  return code && /^P\d{4}$/.test(code) ? code : null
}

export function isConnectionError(error: unknown): boolean {
  const code = prismaErrorCode(error)
  return code !== null && CONNECTION_CODES.has(code)
}

export function neverReachedDatabase(error: unknown): boolean {
  const code = prismaErrorCode(error)
  return code !== null && NEVER_SENT_CODES.has(code)
}

/** Any error thrown by Prisma (its classes are all named PrismaClient...). */
export function isPrismaError(error: unknown): boolean {
  return error instanceof Error && error.name.startsWith('PrismaClient')
}

/**
 * Runs `run`; if it fails before reaching the database, waits and runs it
 * once more. Any other error, or a second failure, is thrown as is.
 */
export async function retryIfNeverSent<T>(
  run: () => Promise<T>,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!neverReachedDatabase(error)) throw error
    await wait(500)
    return run()
  }
}
