import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fetchGitHubLogin, hasPushAccess, isLoginAllowed } from '../access'
import { jsonResponse, mockFetchByUrl } from '../../api/__tests__/helpers'

beforeEach(() => {
  vi.stubEnv('ALLOWED_GITHUB_LOGINS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('isLoginAllowed', () => {
  it('allows everyone when the allowlist is unset', () => {
    expect(isLoginAllowed('anyone')).toBe(true)
  })

  it('is case-insensitive and ignores whitespace when set', () => {
    vi.stubEnv('ALLOWED_GITHUB_LOGINS', ' UgurTheG , other ')
    expect(isLoginAllowed('ugurtheg')).toBe(true)
    expect(isLoginAllowed('OTHER')).toBe(true)
    expect(isLoginAllowed('stranger')).toBe(false)
  })
})

describe('hasPushAccess', () => {
  it('is true only when GitHub reports push permission', async () => {
    mockFetchByUrl([['/repos/', jsonResponse({ permissions: { push: true } })]])
    expect(await hasPushAccess('t')).toBe(true)
  })

  it('fails closed on read-only access, missing permissions, errors and network failures', async () => {
    mockFetchByUrl([['/repos/', jsonResponse({ permissions: { pull: true, push: false } })]])
    expect(await hasPushAccess('t')).toBe(false)
    vi.restoreAllMocks()
    mockFetchByUrl([['/repos/', jsonResponse({ full_name: 'x' })]])
    expect(await hasPushAccess('t')).toBe(false)
    vi.restoreAllMocks()
    mockFetchByUrl([['/repos/', jsonResponse({}, 404)]])
    expect(await hasPushAccess('t')).toBe(false)
    vi.restoreAllMocks()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
    expect(await hasPushAccess('t')).toBe(false)
  })
})

describe('fetchGitHubLogin', () => {
  it('lower-cases the login and returns "" on failure', async () => {
    mockFetchByUrl([['/user', jsonResponse({ login: 'UgurTheG' })]])
    expect(await fetchGitHubLogin('t')).toBe('ugurtheg')
    vi.restoreAllMocks()
    mockFetchByUrl([['/user', jsonResponse({}, 401)]])
    expect(await fetchGitHubLogin('t')).toBe('')
  })
})
