/**
 * A read-only context for the ChatGPT connector (business rule 30,
 * checklist 9: "ChatGPT connector can't change anything").
 *
 * The connector answers by calling the same data routes the screens use, so
 * what ChatGPT reads is what the screens show. While that runs:
 *   - the session check is satisfied by a stand-in user (lib/auth.ts), since
 *     the connector has its own key and no browser session;
 *   - the database client refuses every write (lib/db.ts), so nothing the
 *     connector reaches can change a record, even by accident;
 *   - the repair-on-read that fills in missing visits is skipped
 *     (lib/operational-reconciliation.ts), because that is a write.
 *
 * Server only.
 */
import { AsyncLocalStorage } from 'node:async_hooks'

const store = new AsyncLocalStorage<{ readOnly: true; who: string }>()

/**
 * Run `work` with every database write refused.
 *
 * The result is awaited inside the context. A Prisma query is lazy: it runs
 * when it is awaited, not when it is written. Without this await, a query
 * handed back unawaited (`() => prisma.x.update(...)`) would run after the
 * context had ended, and its write would get through.
 */
export function runReadOnly<T>(who: string, work: () => Promise<T>): Promise<T> {
  return store.run({ readOnly: true, who }, async () => await work())
}

/** True inside runReadOnly. */
export function isReadOnly(): boolean {
  return store.getStore()?.readOnly === true
}

/** The stand-in user for the session check, or null outside a read-only context. */
export function readOnlyUser(): { id: string; email: string; name: string } | null {
  const ctx = store.getStore()
  return ctx ? { id: 'read-only-connector', email: 'connector@read-only.invalid', name: ctx.who } : null
}

export class ReadOnlyViolation extends Error {
  constructor(operation: string, model?: string) {
    super(`Read-only: ${model ? `${model}.` : ''}${operation} is not allowed from the connector.`)
    this.name = 'ReadOnlyViolation'
  }
}

/** Prisma operations that only read. Anything else is refused in a read-only context. */
const READS = new Set([
  'findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany',
  'count', 'aggregate', 'groupBy', '$queryRaw', '$queryRawUnsafe',
])

/** Throws when a write is attempted in a read-only context. */
export function assertMayRun(operation: string, model?: string): void {
  if (isReadOnly() && !READS.has(operation)) throw new ReadOnlyViolation(operation, model)
}
