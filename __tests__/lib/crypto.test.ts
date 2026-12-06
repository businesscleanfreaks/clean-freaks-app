/**
 * Audit, Dec 5, finding 10: the encryption of stored email passwords had no
 * test. The fixed value below was made with the original recipe, so a change
 * to how the key is derived fails here instead of silently breaking the
 * passwords already in the database.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { decryptSecret, encryptSecret } from '@/lib/crypto'

afterEach(() => vi.unstubAllEnvs())

describe('stored secret encryption', () => {
  it('decrypts what it encrypts, and empty stays empty', () => {
    vi.stubEnv('SESSION_SECRET', 'test-only-session-secret')
    const stored = encryptSecret('gmail app password')
    expect(stored).toMatch(/^v1:/)
    expect(stored).not.toContain('gmail')
    expect(decryptSecret(stored)).toBe('gmail app password')
    expect(encryptSecret('')).toBe('')
    expect(decryptSecret(null)).toBe('')
  })

  it('still decrypts a value stored by the original code', () => {
    vi.stubEnv('SESSION_SECRET', 'test-only-session-secret')
    expect(decryptSecret('v1:BwcHBwcHBwcHBwcH:UjntYXVijS8qVRiZ6+4LIQ==:Jd8XrfSl78XEHDaeaiaC+s/n')).toBe('gmail app password')
  })

  it('a changed secret or an edited value gives "" instead of crashing', () => {
    vi.stubEnv('SESSION_SECRET', 'test-only-session-secret')
    const stored = encryptSecret('gmail app password')
    expect(decryptSecret(stored.slice(0, -4) + 'AAAA')).toBe('')
    vi.stubEnv('SESSION_SECRET', 'a-different-secret')
    expect(decryptSecret(stored)).toBe('')
  })

  it('passes an old plaintext value through unchanged', () => {
    expect(decryptSecret('plain-old-password')).toBe('plain-old-password')
  })
})
