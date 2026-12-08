/**
 * #1626 — optional server-side session revocation.
 *
 * The portal session is a stateless Auth.js JWT that slides on every
 * response, so signing out only deletes the cookie in the browser that
 * signed out. A copied cookie, or a response that lands just after sign-out
 * and re-sets it, stays valid until the JWT expires.
 *
 * When `SESSION_REVOCATION_REDIS_URL` is set, sign-out writes the session's
 * `sid` claim to a Redis deny-list (TTL = session max age, the longest the
 * JWT can still be valid) and middleware refuses any session whose sid is
 * listed. When it is unset nothing here touches the network — the store is
 * the partner's choice, not a requirement. (Middleware still runs on Node and
 * still strips the session cookie from prefetch responses either way.)
 *
 * Node runtime only (ioredis). Middleware runs on Node for this reason.
 */

import type Redis from 'ioredis'
import { getToken } from 'next-auth/jwt'
import { SESSION_MAX_AGE_SECONDS } from '../auth.config'

const KEY_PREFIX = 'portal:revoked-sid:'

// The in-flight construction, shared so concurrent first requests build ONE
// client. Reset on failure so a later request can retry.
let pending: Promise<Redis | null> | undefined

function getClient(): Promise<Redis | null> {
  pending ??= (async () => {
    const url = process.env['SESSION_REVOCATION_REDIS_URL']
    if (!url) return null
    const { Redis: RedisClient } = await import('ioredis')
    const client = new RedisClient(url, {
      // ioredis 6 defaults to RESP3; pin RESP2 so older managed Redis servers
      // (e.g. Azure Cache for Redis 6.0) complete the handshake.
      protocol: 2,
      // Every portal request waits on this check, so an unreachable store must
      // fail fast (→ 503) rather than queue requests behind reconnect attempts.
      maxRetriesPerRequest: 1,
      commandTimeout: 2000,
      connectTimeout: 2000,
    })
    // Without a listener every reconnect failure is an unhandled 'error'
    // event. Log the first one per outage; 'ready' re-arms it.
    let down = false
    client.on('error', (err: Error) => {
      if (down) return
      down = true
      console.error(
        `partner-portal: session revocation store unreachable — ${err.message}. ` +
          'Protected routes answer 503 until it recovers.',
      )
    })
    client.on('ready', () => {
      down = false
    })
    return client
  })().catch((err: unknown) => {
    pending = undefined
    console.error(
      `partner-portal: could not create the session revocation store client — ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    throw err
  })
  return pending
}

export function revocationEnabled(): boolean {
  return Boolean(process.env['SESSION_REVOCATION_REDIS_URL'])
}

/**
 * Deny-list TTL: the longest a cookie for this sid can still be valid. The
 * minute of slack covers a sliding refresh that was already in flight when
 * the user signed out (middleware never refreshes a revoked cookie after).
 */
export const REVOKED_TTL_SECONDS = SESSION_MAX_AGE_SECONDS + 60

/** Add a sid to the deny-list. No-op when revocation is not configured. */
export async function revokeSession(sid: string): Promise<void> {
  const client = await getClient()
  if (!client) return
  await client.set(KEY_PREFIX + sid, '1', 'EX', REVOKED_TTL_SECONDS)
}

/**
 * The `sid` claim of the session cookie in these request headers. Uses
 * getToken(), which reassembles chunked cookies — never decode by hand.
 */
export async function readSid(headers: Headers): Promise<unknown> {
  const token = await getToken({
    req: { headers },
    secret: process.env['AUTH_SECRET'],
    // Must match the cookie name Auth.js chose: `__Secure-` prefixed when
    // the portal's external URL (AUTH_URL) is https.
    secureCookie: (process.env['AUTH_URL'] ?? '').startsWith('https:'),
  })
  return token?.['sid']
}

/**
 * Revoke the caller's session BEFORE signing out (the Sign out button).
 * Throws if the write fails, so sign-out is refused and the user can retry:
 * reporting success while no deny-list entry exists would leave a copied
 * cookie valid once the store recovers. (Auth.js swallows errors thrown from
 * `events.signOut`, so that hook alone cannot refuse a sign-out.)
 */
export async function revokeCurrentSession(headers: Headers): Promise<void> {
  if (!revocationEnabled()) return
  const sid = await readSid(headers)
  if (typeof sid !== 'string' || !sid) return
  await revokeSession(sid)
}

/**
 * Auth.js `events.signOut` handler — covers sign-outs that do not go through
 * the Sign out button (the client-side expiry watcher's POST
 * /api/auth/signout, fired as the JWT is about to expire anyway). With the
 * JWT strategy the message carries the decoded token. Auth.js swallows errors
 * from this hook and clears the cookie regardless, so a failed write is
 * logged here; the Sign out button uses revokeCurrentSession() first, which
 * does refuse.
 */
export async function revokeOnSignOut(
  message: { token?: Record<string, unknown> | null } | { session?: unknown },
): Promise<void> {
  const sid = 'token' in message ? message.token?.['sid'] : undefined
  if (typeof sid !== 'string' || !sid) return
  try {
    await revokeSession(sid)
  } catch (err) {
    console.error(
      `partner-portal: session revocation write failed on Auth.js sign-out — ${
        err instanceof Error ? err.message : String(err)
      }. The cookie was cleared anyway, but this session is NOT on the ` +
        'deny-list: a copy of its cookie stays valid until it expires.',
    )
  }
}

export type SessionVerdict = 'allowed' | 'revoked' | 'unavailable'

/**
 * Decide whether a signed-in session may proceed. Only meaningful when
 * revocation is configured (returns 'allowed' otherwise).
 *
 * - A token without a sid is treated as revoked: it was minted before this
 *   feature (one re-sign-in) or the cookie could not be read, and either way
 *   it cannot be checked. Silently allowing it would make a misconfigured
 *   deny-list look like a working one.
 * - A store error — including failing to load or build the client — is
 *   'unavailable' and the caller refuses the request (fail closed, like the
 *   membership check at sign-in).
 */
export async function checkSession(sid: unknown): Promise<SessionVerdict> {
  try {
    // Inside the try: a failed import or client construction is the store
    // being unavailable, not a 500 for the whole portal.
    const client = await getClient()
    if (!client) return 'allowed'
    if (typeof sid !== 'string' || !sid) return 'revoked'
    return (await client.exists(KEY_PREFIX + sid)) ? 'revoked' : 'allowed'
  } catch {
    return 'unavailable'
  }
}

/** Test-only. */
export function _resetSessionRevocation(): void {
  pending = undefined
}
