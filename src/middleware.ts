/**
 * Auth gate + per-request CSP nonce.
 *
 * - Redirect anonymous users to /sign-in for any route under (authenticated)
 * - Mint a fresh nonce for the inline branding <style> block in layout.tsx
 *   so we can keep `style-src 'self' 'nonce-…'` instead of `'unsafe-inline'`
 */

import NextAuth from 'next-auth'
import { NextRequest, NextResponse, type NextFetchEvent } from 'next/server'
import { authConfig } from './auth.config'
import { checkSession, readSid, revocationEnabled } from './lib/sessionRevocation'

const { auth } = NextAuth(authConfig)

const PUBLIC_PATHS = new Set([
  '/sign-in',
  // Must match auth.config.ts pages.error. Was '/auth/error', a path that does
  // not exist: `(auth)` is a route group and never appears in the URL. The real
  // page at /error was therefore NOT public and middleware bounced it to
  // /sign-in, so the error page was unreachable from both directions.
  '/error',
  '/offline',
  '/sw.js',
  '/manifest.webmanifest',
])

const PUBLIC_PREFIXES = [
  '/api/auth/',
  '/api/health',
  '/api/ready',
  '/_next/',
  '/favicon',
  '/icons/',
  // #325 F28 — short-link report viewer. Public by design (the token IS
  // the access credential; rate-limited at the platform). Customers don't
  // have portal logins.
  '/r/',
]

function isPublic(pathname: string): boolean {
  if (PUBLIC_PATHS.has(pathname)) return true
  return PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))
}

const authed = auth(async (req) => {
  const { nextUrl } = req
  const path = nextUrl.pathname

  // Mint a per-request nonce. Used by layout.tsx for the branding <style>
  // block. Forwarded via response header so the App-Router root layout can
  // read it via `headers()`.
  const nonce = generateNonce()

  // Build CSP. style-src includes the nonce so layout.tsx's <style> block
  // can render under strict CSP. script-src 'self' + 'nonce-…' so any
  // future inline scripts (none today) would be opt-in.
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    // Style: allow `'unsafe-inline'` because the platform-rendered email
    // and report HTML inside the branding-preview iframe carries inline
    // `style="..."` attributes (table-based email layouts always do).
    // When `srcDoc` + `allow-same-origin` is used, the iframe inherits
    // the parent CSP — so the parent must allow inline styles. We drop
    // the style nonce here (browsers ignore `'unsafe-inline'` when a
    // nonce is present). Our own portal styles use ordinary stylesheets,
    // not inline `style=` attributes, so this doesn't loosen security
    // for the rest of the app meaningfully. Inline scripts still
    // require nonce.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://login.microsoftonline.com https://graph.microsoft.com",
    "frame-ancestors 'none'",
    // Report viewer iframes the SAS-signed URL on Azure Blob Storage. Allow
    // the canonical Azure Blob hosts so the viewer renders. The SAS token
    // is the actual access control — CSP just allows the iframe to load.
    // `blob:` is for the branding preview which uses Blob URLs to give the
    // iframe its own document context.
    "frame-src 'self' blob: https://*.blob.core.windows.net",
    "base-uri 'self'",
    "form-action 'self' https://login.microsoftonline.com",
    // PWA: explicit manifest-src so strict-CSP browsers fetch the manifest.
    "manifest-src 'self'",
    // PWA: SW lives at /sw.js — same-origin, default-src would already cover
    // it, but be explicit so browsers that enforce worker-src don't reject.
    "worker-src 'self'",
  ].join('; ')

  // Forward the nonce to the rendering pipeline via a request header.
  const requestHeaders = new Headers(req.headers)
  requestHeaders.set('x-nonce', nonce)

  // Auth check.
  if (!req.auth && !isPublic(path)) {
    const url = nextUrl.clone()
    url.pathname = '/sign-in'
    url.searchParams.set('callbackUrl', path)
    return NextResponse.redirect(url)
  }

  const response = NextResponse.next({ request: { headers: requestHeaders } })
  response.headers.set('Content-Security-Policy', csp)
  return response
})

/**
 * #1626 — Auth.js re-issues the sliding session cookie on every response it
 * handles. A Next.js prefetch is fired in the background (and can land after
 * the user signed out), so it must not refresh or re-create the cookie.
 */
export function isPrefetch(req: Request): boolean {
  const h = req.headers
  return (
    h.has('next-router-prefetch') ||
    h.get('purpose') === 'prefetch' ||
    (h.get('sec-purpose') ?? '').includes('prefetch')
  )
}

const SESSION_COOKIE_NAME = /^(__Secure-)?authjs\.session-token(\.\d+)?$/
const SESSION_COOKIE = /^(__Secure-)?authjs\.session-token(\.\d+)?=/

export function withoutSessionCookies(res: Response): Response {
  const cookies = res.headers.getSetCookie()
  if (!cookies.some((c) => SESSION_COOKIE.test(c))) return res
  const headers = new Headers(res.headers)
  headers.delete('set-cookie')
  for (const c of cookies) if (!SESSION_COOKIE.test(c)) headers.append('set-cookie', c)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/** The same request with the session cookie (all chunks) removed. */
function anonymous(req: NextRequest, names: string[]): NextRequest {
  const cookie = req.cookies
    .getAll()
    .filter((c) => !names.includes(c.name))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ')
  const headers = new Headers(req.headers)
  if (cookie) headers.set('cookie', cookie)
  else headers.delete('cookie')
  return new NextRequest(req.url, { headers, method: req.method })
}

function expireCookie(name: string): string {
  const secure = name.startsWith('__Secure-') ? '; Secure' : ''
  return `${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`
}

export default async function middleware(req: NextRequest, ev: NextFetchEvent) {
  // #1626 — server-side revocation, only when the partner configured a store.
  // Checked for EVERY request that carries a session cookie, public paths
  // included: Auth.js re-issues the sliding cookie on all of them, so a
  // revoked cookie that was refreshed on e.g. /api/auth/session would outlive
  // its deny-list entry.
  let request = req
  let expire: string[] = []
  const names = revocationEnabled()
    ? req.cookies
        .getAll()
        .map((c) => c.name)
        .filter((n) => SESSION_COOKIE_NAME.test(n))
    : []
  if (names.length) {
    const verdict = await checkSession(await readSid(req.headers))
    if (verdict === 'unavailable' && !isPublic(req.nextUrl.pathname)) {
      // Fail closed: if the deny-list cannot be read we cannot tell a revoked
      // session from a live one.
      return new NextResponse('Session store unavailable', {
        status: 503,
        headers: { 'Retry-After': '5' },
      })
    }
    if (verdict !== 'allowed') {
      // Proceed as anonymous: protected routes redirect to /sign-in, the
      // session endpoint returns no session, and nothing re-issues the cookie.
      request = anonymous(req, names)
      // Only a known-revoked cookie is deleted; an unverifiable one (store
      // down, public path) may still be live.
      if (verdict === 'revoked') expire = names
    }
  }

  // Auth.js types this wrapper as a route handler; in middleware it only
  // forwards the second argument, and it always resolves to a Response.
  let res = (await authed(request, ev as never)) as Response
  if (isPrefetch(req) || request !== req) res = withoutSessionCookies(res)
  for (const name of expire) res.headers.append('set-cookie', expireCookie(name))
  return res
}

function generateNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  // base64url
  return Buffer.from(bytes).toString('base64url')
}

export const config = {
  // Node, not edge: the #1626 deny-list check uses ioredis.
  runtime: 'nodejs',
  matcher: [
    // Exclude static assets and Next internals; everything else passes through middleware.
    '/((?!_next/static|_next/image|favicon\\.ico).*)',
  ],
}
