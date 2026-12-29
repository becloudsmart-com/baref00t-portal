# Environment variables reference

The portal validates env on boot via zod (`src/env.ts`). Anything required and missing/malformed causes the container to exit with a clear error before serving any request.

## Required

| Var | Type | Description |
|---|---|---|
| `BAREF00T_API_KEY` | `pk_live_…` or `pk_test_…` | Your partner API key from the hosted dashboard. |
| `AUTH_SECRET` | string ≥32 chars | Used to sign NextAuth JWTs. Generate: `openssl rand -base64 32`. |
| `AUTH_URL` | URL | The externally-reachable URL of this portal (e.g. `https://portal.acme.com`). Must match the Entra redirect URI prefix. |
| `AZURE_AD_TENANT_ID` | GUID | Your Microsoft Entra tenant id. |
| `AZURE_AD_CLIENT_ID` | GUID | Your Entra app reg client id. |
| `AZURE_AD_CLIENT_SECRET` | string | Your Entra app reg client secret value. |
| `BRAND_NAME` | string | Display name shown in nav, footer, sign-in page. |
| `BRAND_PRIMARY_COLOR` | `#RRGGBB` | 6-digit hex. Used for buttons, badges, focus rings. |

## Optional with defaults

| Var | Default | Description |
|---|---|---|
| `BAREF00T_API_BASE` | `https://api.baref00t.io` | Override only for staging tests. |
| `BRAND_LOGO_URL` | (none) | Full URL to a logo image (PNG/SVG). Renders in nav + sign-in page. |
| `BRAND_FAVICON_URL` | (none) | Full URL to a favicon. |
| `BRAND_FOOTER_TEXT` | (empty → defaults to `© <year> <name>`) | Custom footer text. |
| `BRAND_CONTACT_EMAIL` | (none) | Linked from footer + sign-in page. |
| `BRAND_THEME` | `dark` | `dark` or `light`. |
| `LOG_LEVEL` | `info` | pino level: `trace` `debug` `info` `warn` `error` `fatal`. |
| `PORT` | `3000` | HTTP port. |
| `NODE_ENV` | `production` | Standard. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | (none) | If set, OpenTelemetry traces are pushed there. |

## Mail (optional)

If `MAIL_FROM_ADDRESS` is unset, all outbound mail is a no-op. See [MAIL-SETUP.md](MAIL-SETUP.md) for the full setup.

| Var | Description |
|---|---|
| `MAIL_FROM_ADDRESS` | Mailbox in your Entra tenant used as the From address. |
| `MAIL_FROM_DISPLAY_NAME` | Optional display name. |

## Session revocation (optional)

| Var | Description |
|---|---|
| `SESSION_REVOCATION_REDIS_URL` | `redis://` or `rediss://` URL of a Redis you run. Unset by default. |

Portal sessions are signed cookies (JWTs) that stay valid for up to 8 hours.
Without a store, signing out only deletes the cookie in the browser that
signed out: a copy of that cookie still works until it expires. The portal
logs a warning at boot when this variable is unset.

Two things apply to every deployment, set or unset: the portal middleware runs
on the Node.js runtime (not edge), and responses to Next.js prefetch requests
no longer re-issue the session cookie (a background prefetch that lands after
sign-out cannot put the cookie back).

When it is set:

- each sign-in gets a random session id;
- sign-out writes that id to Redis with an 8-hour TTL (the longest the cookie
  can still be valid), and every request carrying a session cookie checks it,
  so a copied cookie stops working at sign-out — it is deleted, never
  refreshed;
- if that write fails when the user clicks **Sign out**, sign-out is refused
  and the user stays signed in to retry, rather than reporting a revocation
  that was never recorded. This applies to the Sign out button only. A
  sign-out through the Auth.js endpoint (`POST /api/auth/signout`, which the
  portal's session-expiry watcher uses) logs `session revocation write failed`
  and clears the cookie anyway, so that session is not on the deny-list and a
  copy of its cookie stays valid until it expires;
- sessions created before you set the variable are asked to sign in again once.

**Risk to weigh before enabling:** Redis becomes a dependency of *every*
authenticated request. If the portal cannot reach it, those requests get
`503 Session store unavailable` (fail closed: a revoked session can't be told
apart from a live one), while sign-in, `/api/health` and the public pages still
work. `/api/ready` does not check Redis, so readiness stays green during a
store outage: alert on the portal's `503` rate (and on the logged
`session revocation store unreachable` line) rather than on the probes. Run it
highly available and close to the portal. Use `rediss://` (TLS)
whenever Redis is not on a private network, and keep the password in the URL
in your secrets manager. It stores only session ids, never tokens or personal
data.

## Secrets handling

- **Never commit `.env`.** The `.gitignore` excludes it.
- **`AUTH_SECRET`** must be at least 32 chars of random entropy. Compromise of this value lets attackers forge session cookies.
- **`AZURE_AD_CLIENT_SECRET`** and **`BAREF00T_API_KEY`** should live in your secrets manager (Vault, Azure Key Vault, AWS Secrets Manager, fly.io secrets, Vercel encrypted env, etc.) — never in plain compose files.
- The portal redacts `BAREF00T_API_KEY`, `AUTH_SECRET`, `AZURE_AD_CLIENT_SECRET`, `Authorization`, `X-Partner-Key`, and `Cookie` from log output.

## Rotation

- **`AUTH_SECRET`** — rotate by setting both old + new comma-separated; existing sessions remain valid until expiry. (Coming in v0.2.)
- **`AZURE_AD_CLIENT_SECRET`** — generate a new secret in Entra (Section 3 of [AZURE-SETUP.md](AZURE-SETUP.md)) → update env → restart container → revoke old secret.
- **`BAREF00T_API_KEY`** — use the in-portal `/admin/api-keys` page; follow the recommended rotation flow shown there.
