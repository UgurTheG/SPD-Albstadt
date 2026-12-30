import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  makeLoginCookieValue,
  parseCookies,
  signState,
  verifyLoginCookie,
  verifyState,
} from '../cookies'

beforeEach(() => {
  vi.stubEnv('STATE_SIGNING_SECRET', 'signing-secret')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('parseCookies', () => {
  it('parses and decodes values', () => {
    expect(parseCookies('a=1; b=hello%20world')).toEqual({ a: '1', b: 'hello world' })
  })

  it('does not throw on malformed percent-encoding', () => {
    expect(() => parseCookies('spd_access_token=%E0; ok=1')).not.toThrow()
    expect(parseCookies('spd_access_token=%E0; ok=1')).toEqual({ spd_access_token: '', ok: '1' })
  })
})

describe('signState / verifyState', () => {
  it('round-trips and rejects tampered or foreign signatures', () => {
    const signed = signState('abc123')
    expect(verifyState(signed)).toBe('abc123')
    expect(verifyState(`${signed}0`)).toBeNull()
    expect(verifyState('abc123.deadbeef')).toBeNull()
    expect(verifyState('abc123')).toBeNull()
    expect(verifyState('abc124.' + signed.split('.')[1])).toBeNull()
  })

  it('rejects signatures made with another secret', () => {
    const signed = signState('abc123')
    vi.stubEnv('STATE_SIGNING_SECRET', 'rotated')
    expect(verifyState(signed)).toBeNull()
  })

  it('rejects a state whose login attempt has timed out', () => {
    vi.useFakeTimers()
    try {
      const signed = signState('abc123')
      vi.advanceTimersByTime(9 * 60 * 1000)
      expect(verifyState(signed)).toBe('abc123')
      vi.advanceTimersByTime(2 * 60 * 1000)
      expect(verifyState(signed)).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('verifyLoginCookie', () => {
  it('returns the login for a cookie the server issued', () => {
    expect(verifyLoginCookie(makeLoginCookieValue('editor', 3600))).toBe('editor')
    expect(verifyLoginCookie(makeLoginCookieValue('some-one-2', 3600))).toBe('some-one-2')
  })

  it('rejects unsigned, tampered, purpose-confused and missing values', () => {
    expect(verifyLoginCookie(undefined)).toBeNull()
    expect(verifyLoginCookie('')).toBeNull()
    expect(verifyLoginCookie('editor')).toBeNull()
    expect(verifyLoginCookie('editor:9999999999999')).toBeNull()
    const signed = makeLoginCookieValue('editor', 3600)
    expect(verifyLoginCookie(signed.replace('editor', 'admin0'))).toBeNull()
    // A valid OAuth state signature must not double as an identity cookie
    expect(verifyLoginCookie(signState('editor:9999999999999'))).toBeNull()
  })

  it('rejects expired cookies', () => {
    expect(verifyLoginCookie(makeLoginCookieValue('editor', -1))).toBeNull()
  })
})
