/**
 * Failed sign-in limits, kept in the database (audit, Dec 5): in server
 * memory each Vercel instance and each cold start began with a fresh count.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prisma } from '@/lib/db'
import {
  checkLoginRateLimit,
  clearLoginAttempts,
  recordFailedLoginAttempt,
} from '@/lib/login-rate-limit'

function requestFor(ip: string) {
  return new Request('http://test/api/auth/login', {
    headers: { 'x-forwarded-for': ip },
  })
}

beforeEach(async () => {
  await prisma.loginAttempt.deleteMany()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
})
afterEach(() => vi.useRealTimers())
afterAll(async () => {
  await prisma.$disconnect()
})

describe('login rate limit', () => {
  it('locks repeated failures for the same IP and email', async () => {
    const request = requestFor('203.0.113.10')
    for (let i = 0; i < 5; i++) {
      expect((await checkLoginRateLimit(request, 'admin@example.com')).limited).toBe(false)
      await recordFailedLoginAttempt(request, 'admin@example.com')
    }

    expect(await checkLoginRateLimit(request, 'admin@example.com')).toMatchObject({
      limited: true,
      remainingTime: 15,
    })
    expect((await checkLoginRateLimit(request, 'other@example.com')).limited).toBe(false)
  })

  it('locks IP-level spraying across many emails', async () => {
    const request = requestFor('203.0.113.11')
    for (let i = 0; i < 25; i++) {
      await recordFailedLoginAttempt(request, `user-${i}@example.com`)
    }

    expect((await checkLoginRateLimit(request, 'new-target@example.com')).limited).toBe(true)
  })

  it('clears a successful login and expires old attempts', async () => {
    const request = requestFor('203.0.113.12')
    for (let i = 0; i < 5; i++) await recordFailedLoginAttempt(request, 'admin@example.com')
    expect((await checkLoginRateLimit(request, 'admin@example.com')).limited).toBe(true)

    await clearLoginAttempts(request, 'admin@example.com')
    expect((await checkLoginRateLimit(request, 'admin@example.com')).limited).toBe(false)

    for (let i = 0; i < 5; i++) await recordFailedLoginAttempt(request, 'admin@example.com')
    vi.setSystemTime(new Date('2026-01-01T00:16:00Z'))
    expect((await checkLoginRateLimit(request, 'admin@example.com')).limited).toBe(false)
    // A failure after the lockout starts a new count at 1, not 6.
    await recordFailedLoginAttempt(request, 'admin@example.com')
    expect((await checkLoginRateLimit(request, 'admin@example.com')).limited).toBe(false)
  })

  it('counts are shared: a fresh server instance sees them', async () => {
    const request = requestFor('203.0.113.13')
    for (let i = 0; i < 5; i++) await recordFailedLoginAttempt(request, 'admin@example.com')
    vi.resetModules() // a cold start: the module loads again with nothing in memory
    const fresh = await import('@/lib/login-rate-limit')
    expect((await fresh.checkLoginRateLimit(request, 'admin@example.com')).limited).toBe(true)
  })
})
