/**
 * Failed sign-in limits: 5 tries per IP and email, 25 per IP, then a
 * 15-minute lockout.
 *
 * The counts are kept in the database. They were kept in server memory, and
 * on Vercel each server instance (and each cold start) began with a fresh
 * count, so the limit could be got around by simply retrying (audit, Dec 5).
 */
import { prisma } from './db'

const MAX_ACCOUNT_ATTEMPTS = 5
const MAX_IP_ATTEMPTS = 25
const LOCKOUT_DURATION_MS = 15 * 60 * 1000

export function getLoginClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  const firstForwarded = forwarded?.split(',')[0]?.trim()
  return firstForwarded || request.headers.get('x-real-ip')?.trim() || 'unknown'
}

function keysFor(request: Request, email: string) {
  const ip = getLoginClientIp(request)
  return {
    ipKey: `ip:${ip}`,
    accountKey: `ip-email:${ip}:${email.trim().toLowerCase()}`,
  }
}

export async function checkLoginRateLimit(request: Request, email: string): Promise<{ limited: boolean; remainingTime?: number }> {
  const { ipKey, accountKey } = keysFor(request, email)
  const now = Date.now()
  const rows = await prisma.loginAttempt.findMany({
    where: { key: { in: [ipKey, accountKey] }, lastAttempt: { gt: new Date(now - LOCKOUT_DURATION_MS) } },
  })
  for (const [key, max] of [[ipKey, MAX_IP_ATTEMPTS], [accountKey, MAX_ACCOUNT_ATTEMPTS]] as const) {
    const row = rows.find(r => r.key === key)
    if (row && row.count >= max) {
      const remainingTime = Math.max(1, Math.ceil((LOCKOUT_DURATION_MS - (now - row.lastAttempt.getTime())) / 1000 / 60))
      return { limited: true, remainingTime }
    }
  }
  return { limited: false }
}

export async function recordFailedLoginAttempt(request: Request, email: string): Promise<void> {
  const { ipKey, accountKey } = keysFor(request, email)
  const at = new Date()
  await prisma.$transaction([
    // Expired counts start over (and old rows don't pile up).
    prisma.loginAttempt.deleteMany({ where: { lastAttempt: { lte: new Date(at.getTime() - LOCKOUT_DURATION_MS) } } }),
    ...[ipKey, accountKey].map(key => prisma.loginAttempt.upsert({
      where: { key },
      create: { key, count: 1, lastAttempt: at },
      update: { count: { increment: 1 }, lastAttempt: at },
    })),
  ])
}

export async function clearLoginAttempts(request: Request, email: string): Promise<void> {
  const { ipKey, accountKey } = keysFor(request, email)
  await prisma.loginAttempt.deleteMany({ where: { key: { in: [ipKey, accountKey] } } })
}
