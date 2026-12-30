import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseCookies, signState, verifyLoginCookie } from '../../server/cookies'
import callback from '../auth/callback'
import refresh from '../auth/refresh'
import session from '../auth/session'
import start from '../auth/start'
import { jsonResponse, makeRequest, makeResponse, mockFetchByUrl } from './helpers'

const ENV = {
  VITE_GITHUB_CLIENT_ID: 'client-id',
  GITHUB_CLIENT_SECRET: 'client-secret',
  STATE_SIGNING_SECRET: 'signing-secret',
  OAUTH_REDIRECT_URI: 'https://www.spd-albstadt.de/api/auth/callback',
}

beforeEach(() => {
  for (const [k, v] of Object.entries(ENV)) vi.stubEnv(k, v)
  vi.stubEnv('ALLOWED_GITHUB_LOGINS', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function setCookies(res: ReturnType<typeof makeResponse>): string[] {
  const raw = res.headers['Set-Cookie']
  return Array.isArray(raw) ? [...raw] : typeof raw === 'string' ? [raw] : []
}

/** The decoded value of the identity cookie among a response's Set-Cookie headers. */
function loginCookieValue(cookies: string[]): string | undefined {
  const header = cookies.find(c => c.startsWith('spd_user_login='))
  return header && parseCookies(header.split(';')[0])['spd_user_login']
}

// ─── start ────────────────────────────────────────────────────────────────────

describe('GET /api/auth/start', () => {
  it('requests the least-privilege scope', () => {
    const res = makeResponse()
    start(makeRequest({ headers: { 'x-forwarded-for': '10.0.0.1' } }), res)
    expect(res.statusCode).toBe(302)
    const location = new URL(String(res.headers['Location']))
    expect(location.searchParams.get('scope')).toBe('read:user public_repo')
    expect(location.searchParams.get('client_id')).toBe('client-id')
  })
})

describe('GET /api/auth/session', () => {
  it('rate-limits repeated checks from one IP', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ login: 'editor' }))
    let last = makeResponse()
    for (let i = 0; i < 61; i++) {
      last = makeResponse()
      await session(
        makeRequest({
          headers: { cookie: 'spd_access_token=gho_x', 'x-forwarded-for': '10.0.9.1' },
        }),
        last,
      )
    }
    expect(last.statusCode).toBe(429)
  })

  it('reports an existing session without exposing the token', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ login: 'editor' }))
    const res = makeResponse()
    await session(
      makeRequest({
        headers: {
          cookie: 'spd_access_token=gho_x; spd_token_expires_at=123',
          'x-forwarded-for': '10.0.9.2',
        },
      }),
      res,
    )
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ authenticated: true, expires_at: 123 })
    expect(JSON.stringify(res.body)).not.toContain('gho_x')
  })
})

// ─── callback ─────────────────────────────────────────────────────────────────

describe('GET /api/auth/callback', () => {
  const state = 'abc123'

  function callbackRequest(ip: string) {
    return makeRequest({
      query: { code: 'the-code', state },
      headers: {
        cookie: `spd_oauth_state=${encodeURIComponent(signState(state))}`,
        'x-forwarded-for': ip,
      },
    })
  }

  function githubRoutes(overrides: { push?: boolean; login?: string } = {}) {
    return mockFetchByUrl([
      ['login/oauth/access_token', jsonResponse({ access_token: 'gho_new', expires_in: 3600 })],
      ['/user', jsonResponse({ login: overrides.login ?? 'Editor' })],
      ['/repos/', jsonResponse({ permissions: { push: overrides.push ?? true } })],
    ])
  }

  it('rejects users without push access even though the token exchange succeeded', async () => {
    githubRoutes({ push: false })
    const res = makeResponse()
    await callback(callbackRequest('10.0.1.1'), res)
    expect(res.headers['Location']).toBe('/admin?auth=error&msg=no_push_access')
    expect(setCookies(res).some(c => c.startsWith('spd_access_token=gho'))).toBe(false)
  })

  it('rejects users outside the allowlist before checking the repo', async () => {
    vi.stubEnv('ALLOWED_GITHUB_LOGINS', 'someone-else')
    const spy = githubRoutes()
    const res = makeResponse()
    await callback(callbackRequest('10.0.1.2'), res)
    expect(res.headers['Location']).toBe('/admin?auth=error&msg=unauthorized_user')
    expect(spy.mock.calls.some(([u]) => String(u).includes('/repos/'))).toBe(false)
  })

  it('sets auth cookies with the verified login for users with push access', async () => {
    githubRoutes()
    const res = makeResponse()
    await callback(callbackRequest('10.0.1.3'), res)
    expect(res.headers['Location']).toBe('/admin?auth=ok')
    const cookies = setCookies(res)
    expect(cookies.some(c => c.startsWith('spd_access_token=gho_new'))).toBe(true)
    expect(verifyLoginCookie(loginCookieValue(cookies))).toBe('editor')
    expect(cookies.some(c => c.startsWith('spd_oauth_state=;'))).toBe(true)
  })
})

// ─── refresh ──────────────────────────────────────────────────────────────────

describe('POST /api/auth/refresh', () => {
  function refreshRequest(ip: string, loginCookie = 'spd_user_login=editor') {
    return makeRequest({
      method: 'POST',
      headers: {
        origin: 'https://www.spd-albstadt.de',
        cookie: `spd_access_token=old; spd_refresh_token=r1; ${loginCookie}`,
        'x-forwarded-for': ip,
      },
    })
  }

  it('locks out a login removed from the allowlist and clears cookies', async () => {
    vi.stubEnv('ALLOWED_GITHUB_LOGINS', 'someone-else')
    mockFetchByUrl([
      ['login/oauth/access_token', jsonResponse({ access_token: 'gho_new' })],
      ['/user', jsonResponse({ login: 'Editor' })],
    ])
    const res = makeResponse()
    await refresh(refreshRequest('10.0.2.1'), res)
    expect(res.statusCode).toBe(401)
    expect(res.body).toEqual({ error: 'unauthorized_user' })
    expect(setCookies(res).some(c => c.startsWith('spd_refresh_token=;'))).toBe(true)
  })

  it('resolves the identity from GitHub, not from a client-controlled cookie', async () => {
    vi.stubEnv('ALLOWED_GITHUB_LOGINS', 'someone-else')
    mockFetchByUrl([
      ['login/oauth/access_token', jsonResponse({ access_token: 'gho_new' })],
      ['/user', jsonResponse({ login: 'Editor' })],
      ['/repos/', jsonResponse({ permissions: { push: true } })],
    ])
    const res = makeResponse()
    // A removed editor replays a cookie naming a colleague who is still allowed
    await refresh(refreshRequest('10.0.2.4', 'spd_user_login=someone-else'), res)
    expect(res.statusCode).toBe(401)
    expect(res.body).toEqual({ error: 'unauthorized_user' })
  })

  it('locks out a login whose push access was revoked', async () => {
    mockFetchByUrl([
      ['login/oauth/access_token', jsonResponse({ access_token: 'gho_new' })],
      ['/user', jsonResponse({ login: 'Editor' })],
      ['/repos/', jsonResponse({ permissions: { push: false } })],
    ])
    const res = makeResponse()
    await refresh(refreshRequest('10.0.2.2'), res)
    expect(res.statusCode).toBe(401)
    expect(res.body).toEqual({ error: 'no_push_access' })
  })

  it('fails closed when the new token cannot be resolved to a login', async () => {
    mockFetchByUrl([
      ['login/oauth/access_token', jsonResponse({ access_token: 'gho_new' })],
      ['/user', jsonResponse({}, 401)],
    ])
    const res = makeResponse()
    await refresh(refreshRequest('10.0.2.5'), res)
    expect(res.statusCode).toBe(401)
    expect(res.body).toEqual({ error: 'refresh_failed' })
    expect(setCookies(res).some(c => c.startsWith('spd_access_token=;'))).toBe(true)
  })

  it('rotates cookies for an authorised login', async () => {
    mockFetchByUrl([
      ['login/oauth/access_token', jsonResponse({ access_token: 'gho_new', expires_in: 100 })],
      ['/user', jsonResponse({ login: 'Editor' })],
      ['/repos/', jsonResponse({ permissions: { push: true } })],
    ])
    const res = makeResponse()
    await refresh(refreshRequest('10.0.2.3'), res)
    expect(res.statusCode).toBe(200)
    const cookies = setCookies(res)
    expect(cookies.some(c => c.startsWith('spd_access_token=gho_new'))).toBe(true)
    expect(verifyLoginCookie(loginCookieValue(cookies))).toBe('editor')
  })
})
