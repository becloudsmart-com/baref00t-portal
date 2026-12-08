/**
 * #1626 — server-side session revocation + no cookie on prefetch.
 *
 * Drives the REAL middleware (Auth.js wrapper included) with a real encoded
 * session cookie; only Redis is replaced by an in-memory fake.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { encode } from 'next-auth/jwt'
import { NextRequest, type NextFetchEvent } from 'next/server'

const store = new Map<string, string>()
const calls: unknown[][] = []
let failing = false
let constructFails = false
const clients: import('node:events').EventEmitter[] = []

vi.mock('ioredis', async () => {
  const { EventEmitter } = await import('node:events')
  return {
    Redis: class extends EventEmitter {
      constructor() {
        if (constructFails) throw new Error('ioredis failed to load')
        super()
        clients.push(this)
      }
      async set(...args: unknown[]) {
        calls.push(['set', ...args])
        if (failing) throw new Error('ECONNREFUSED')
        store.set(String(args[0]), String(args[1]))
        return 'OK'
      }
      async exists(key: string) {
        if (failing) throw new Error('ECONNREFUSED')
        return store.has(key) ? 1 : 0
      }
    },
  }
})

const SECRET = 'test-secret-test-secret-test-secret-0123'
const ORIGIN = 'http://localhost:3001'
const COOKIE = 'authjs.session-token'

type Mod = typeof import('../../src/middleware')
type Rev = typeof import('../../src/lib/sessionRevocation')
let middleware: Mod['default']
let rev: Rev

beforeAll(async () => {
  vi.stubEnv('AUTH_SECRET', SECRET)
  vi.stubEnv('AUTH_URL', ORIGIN)
  vi.stubEnv('AZURE_AD_TENANT_ID', '00000000-0000-0000-0000-000000000000')
  vi.stubEnv('AZURE_AD_CLIENT_ID', '00000000-0000-0000-0000-000000000000')
  vi.stubEnv('AZURE_AD_CLIENT_SECRET', 'x')
  middleware = (await import('../../src/middleware')).default
  rev = await import('../../src/lib/sessionRevocation')
})

beforeEach(() => {
  store.clear()
  calls.length = 0
  failing = false
  constructFails = false
  clients.length = 0
  rev._resetSessionRevocation()
  vi.stubEnv('SESSION_REVOCATION_REDIS_URL', 'redis://localhost:6379')
})

afterEach(() => {
  vi.stubEnv('SESSION_REVOCATION_REDIS_URL', '')
})

async function sessionCookie(claims: Record<string, unknown>): Promise<string> {
  const jwt = await encode({
    token: { sub: 'u1', name: 'Pat', email: 'pat@example.com', ...claims },
    secret: SECRET,
    salt: COOKIE,
  })
  return `${COOKIE}=${jwt}`
}

function request(path: string, cookie: string, headers: Record<string, string> = {}) {
  return new NextRequest(`${ORIGIN}${path}`, { headers: { cookie, ...headers } })
}

const run = (req: NextRequest) => middleware(req, {} as NextFetchEvent)
const isRedirectToSignIn = (res: Response) =>
  res.status >= 300 && res.status < 400 && (res.headers.get('location') ?? '').includes('/sign-in')

describe('#1626 deny-list in middleware', () => {
  it('allows a live sid', async () => {
    const res = await run(request('/customers', await sessionCookie({ sid: 'live-sid' })))
    expect(isRedirectToSignIn(res)).toBe(false)
    expect(res.status).toBe(200)
  })

  it('refuses a revoked sid', async () => {
    await rev.revokeSession('dead-sid')
    const res = await run(request('/customers', await sessionCookie({ sid: 'dead-sid' })))
    expect(isRedirectToSignIn(res)).toBe(true)
  })

  it('refuses a session with no sid when revocation is on', async () => {
    const res = await run(request('/customers', await sessionCookie({})))
    expect(isRedirectToSignIn(res)).toBe(true)
  })

  it('fails closed (503) when the store is unreachable', async () => {
    failing = true
    const res = await run(request('/customers', await sessionCookie({ sid: 'live-sid' })))
    expect(res.status).toBe(503)
  })

  it('answers 503, not a 500, when the client cannot be created; retries later', async () => {
    constructFails = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cookie = await sessionCookie({ sid: 'live-sid' })
    expect((await run(request('/customers', cookie))).status).toBe(503)
    // Public path: served anonymously instead of failing.
    expect((await run(request('/sign-in', cookie))).status).toBe(200)
    spy.mockRestore()
    constructFails = false
    expect((await run(request('/customers', cookie))).status).toBe(200)
  })

  it('builds one client for concurrent first requests', async () => {
    const verdicts = await Promise.all([
      rev.checkSession('a'),
      rev.checkSession('b'),
      rev.checkSession('c'),
    ])
    expect(verdicts).toEqual(['allowed', 'allowed', 'allowed'])
    expect(clients).toHaveLength(1)
  })

  it('logs a store outage once, and again only after it recovered', async () => {
    await rev.checkSession('a')
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const client = clients[0]!
    client.emit('error', new Error('ECONNREFUSED'))
    client.emit('error', new Error('ECONNREFUSED'))
    expect(spy).toHaveBeenCalledTimes(1)
    client.emit('ready')
    client.emit('error', new Error('ECONNRESET'))
    expect(spy).toHaveBeenCalledTimes(2)
    spy.mockRestore()
  })

  it('does not consult the store when SESSION_REVOCATION_REDIS_URL is unset', async () => {
    vi.stubEnv('SESSION_REVOCATION_REDIS_URL', '')
    rev._resetSessionRevocation()
    failing = true // would 503 if the store were touched
    const res = await run(request('/customers', await sessionCookie({})))
    expect(res.status).toBe(200)
  })
})

const refreshed = (res: Response) =>
  res.headers.getSetCookie().filter((c) => c.startsWith(`${COOKIE}=`) && !c.includes('Max-Age=0'))
const expired = (res: Response) =>
  res.headers.getSetCookie().filter((c) => c.startsWith(`${COOKIE}=;`) && c.includes('Max-Age=0'))
const downstreamCookie = (res: Response) => res.headers.get('x-middleware-request-cookie') ?? ''

describe('#1626 a revoked cookie is never refreshed (Codex P1)', () => {
  it('control: a live session reaches the app with its cookie', async () => {
    const res = await run(request('/customers', await sessionCookie({ sid: 'live-sid' })))
    expect(downstreamCookie(res)).toContain(COOKIE)
    expect(expired(res)).toEqual([])
  })

  it('public /api/auth/session: no session downstream, cookie deleted not refreshed', async () => {
    await rev.revokeSession('dead-sid')
    const res = await run(request('/api/auth/session', await sessionCookie({ sid: 'dead-sid' })))
    expect(downstreamCookie(res)).not.toContain(COOKIE)
    expect(refreshed(res)).toEqual([])
    expect(expired(res)).toHaveLength(1)
  })

  it('protected route: redirected, cookie deleted not refreshed', async () => {
    await rev.revokeSession('dead-sid')
    const res = await run(request('/customers', await sessionCookie({ sid: 'dead-sid' })))
    expect(isRedirectToSignIn(res)).toBe(true)
    expect(refreshed(res)).toEqual([])
    expect(expired(res)).toHaveLength(1)
  })

  it('store down on a public path: served anonymously, cookie kept (may be live)', async () => {
    failing = true
    const res = await run(request('/sign-in', await sessionCookie({ sid: 'live-sid' })))
    expect(res.status).toBe(200)
    expect(downstreamCookie(res)).not.toContain(COOKIE)
    expect(refreshed(res)).toEqual([])
    expect(expired(res)).toEqual([])
  })
})

describe('#1626 Sign out button revokes first (Codex P1)', () => {
  it('writes the deny-list entry for the current session', async () => {
    const headers = new Headers({ cookie: await sessionCookie({ sid: 'abc' }) })
    await rev.revokeCurrentSession(headers)
    expect(store.has('portal:revoked-sid:abc')).toBe(true)
  })

  it('throws when the write fails, so sign-out is refused', async () => {
    failing = true
    const headers = new Headers({ cookie: await sessionCookie({ sid: 'abc' }) })
    await expect(rev.revokeCurrentSession(headers)).rejects.toThrow('ECONNREFUSED')
  })
})

describe('#1626 prefetch responses', () => {
  it('re-issues the session cookie on a normal navigation (control)', async () => {
    const res = await run(request('/customers', await sessionCookie({ sid: 'live-sid' })))
    expect(res.headers.getSetCookie().some((c) => c.startsWith(`${COOKIE}=`))).toBe(true)
  })

  it.each<Record<string, string>>([
    { 'next-router-prefetch': '1' },
    { purpose: 'prefetch' },
    { 'sec-purpose': 'prefetch;prerender' },
  ])('sets no session cookie on a prefetch (%o)', async (headers) => {
    const res = await run(request('/customers', await sessionCookie({ sid: 'live-sid' }), headers))
    expect(res.status).toBe(200)
    expect(res.headers.getSetCookie().filter((c) => c.includes('session-token'))).toEqual([])
  })
})

describe('#1626 sign-out writes the deny-list entry', () => {
  it('stores the sid with TTL = session max age', async () => {
    await rev.revokeOnSignOut({ token: { sid: 'abc' } })
    expect(calls).toEqual([['set', 'portal:revoked-sid:abc', '1', 'EX', 60 * 60 * 8 + 60]])
  })

  it('does not throw when the store write fails, and warns that the sid is not revoked', async () => {
    failing = true
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(rev.revokeOnSignOut({ token: { sid: 'abc' } })).resolves.toBeUndefined()
    expect(String(spy.mock.calls[0]?.[0])).toContain('NOT on the deny-list')
    spy.mockRestore()
  })

  it('auth.ts wires revokeOnSignOut as the signOut event', async () => {
    vi.resetModules()
    const seen: Array<Record<string, unknown>> = []
    vi.doMock('next-auth', () => ({
      default: (config: Record<string, unknown>) => {
        seen.push(config)
        return { handlers: {}, auth: () => null, signIn: () => null, signOut: () => null }
      },
    }))
    // Not under test here; keeps the platform SDK out of this import graph.
    vi.doMock('../../src/lib/membership', () => ({
      resolveMembership: vi.fn(),
      directoryEmail: vi.fn(),
    }))
    const fresh = await import('../../src/lib/sessionRevocation')
    await import('../../src/auth')
    vi.doUnmock('next-auth')
    vi.doUnmock('../../src/lib/membership')
    const events = seen[0]?.['events'] as { signOut?: unknown } | undefined
    expect(events?.signOut).toBe(fresh.revokeOnSignOut)
  })
})
