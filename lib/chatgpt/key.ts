/**
 * The ChatGPT connector's key.
 *
 * ChatGPT reaches the connector at an address that ends in a long random key.
 * The key is shown once, when it is made, and only its SHA-256 fingerprint is
 * stored: nobody can read the key back out of the app or the database. Making
 * a new key replaces the old one; turning the connector off removes it.
 */
import crypto from 'node:crypto'
import { prisma } from '../db'

const SINGLETON_ID = 'singleton'
const fingerprint = (key: string) => crypto.createHash('sha256').update(key).digest('hex')

export async function connectorStatus(): Promise<{ on: boolean; createdAt: string | null; lastUsedAt: string | null }> {
  const row = await prisma.businessSettings.findUnique({
    where: { id: SINGLETON_ID },
    select: { connectorKeyHash: true, connectorKeyCreatedAt: true, connectorLastUsedAt: true },
  })
  return {
    on: !!row?.connectorKeyHash,
    createdAt: row?.connectorKeyCreatedAt?.toISOString() ?? null,
    lastUsedAt: row?.connectorLastUsedAt?.toISOString() ?? null,
  }
}

/** Make a new key (replacing any old one) and return it. This is the only time it exists in the clear. */
export async function createConnectorKey(): Promise<string> {
  const key = `cf_${crypto.randomBytes(32).toString('base64url')}`
  const data = { connectorKeyHash: fingerprint(key), connectorKeyCreatedAt: new Date(), connectorLastUsedAt: null }
  await prisma.businessSettings.upsert({ where: { id: SINGLETON_ID }, update: data, create: { id: SINGLETON_ID, ...data } })
  return key
}

export async function removeConnectorKey(): Promise<void> {
  await prisma.businessSettings.updateMany({
    where: { id: SINGLETON_ID },
    data: { connectorKeyHash: null, connectorKeyCreatedAt: null, connectorLastUsedAt: null },
  })
}

/** True when `key` is the current key. Compared in constant time. */
export async function isConnectorKey(key: string): Promise<boolean> {
  if (!/^cf_[A-Za-z0-9_-]{40,}$/.test(key)) return false
  const row = await prisma.businessSettings.findUnique({ where: { id: SINGLETON_ID }, select: { connectorKeyHash: true } })
  if (!row?.connectorKeyHash) return false
  const a = Buffer.from(fingerprint(key), 'hex')
  const b = Buffer.from(row.connectorKeyHash, 'hex')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

/** Note that the connector was used, at most once a minute. */
let lastNoted = 0
export async function noteConnectorUse(): Promise<void> {
  if (Date.now() - lastNoted < 60_000) return
  lastNoted = Date.now()
  await prisma.businessSettings.updateMany({ where: { id: SINGLETON_ID }, data: { connectorLastUsedAt: new Date() } }).catch(() => {})
}
