import { PrismaClient } from '@prisma/client'
import { retryIfNeverSent } from './db-errors'
import { assertMayRun } from './read-only-context'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

function getPrismaClient(): PrismaClient {
  if (globalForPrisma.prisma) {
    return globalForPrisma.prisma
  }

  // Configure connection pool for serverless environment
  // This helps prevent "max clients reached" errors
  const base = new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
    datasources: {
      db: {
        url: process.env.DATABASE_URL,
      },
    },
  })

  // A query that never reached the database (no free connection in time,
  // server not reachable) is run once more after a short wait, instead of
  // the page showing an error (lib/db-errors.ts). Queries that did reach it
  // are never repeated, so nothing is saved twice.
  const client = base.$extends({
    query: {
      $allOperations({ args, query, operation, model }) {
        // The ChatGPT connector runs read-only: every write is refused here,
        // whatever code tried it (lib/read-only-context.ts).
        assertMayRun(operation, model)
        return retryIfNeverSent(() => query(args))
      },
    },
  }) as unknown as PrismaClient

  // In production, also cache the client to reuse connections
  globalForPrisma.prisma = client

  return client
}

export const prisma: PrismaClient = getPrismaClient()
