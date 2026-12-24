# Authentication, sessions and user isolation (Prompt 01B)

## Model
- **Opaque server-side sessions.** `POST /api/auth/login|register` creates a 256-bit random id
  (`crypto.randomBytes(32)`, base64url) and sets it in an **HttpOnly** cookie. JavaScript never sees it.
- **Redis stores only `sha256(id)`** (`monitorae:session:<hash>`) with `{userId, createdAt, expiresAt}`.
  A Redis dump cannot be used to impersonate anyone.
- **Absolute expiry** (`AUTH_TOKEN_TTL_SECONDS`, default 7 days): the TTL is set once at creation and never extended.
- **Fail closed:** if Redis is unreachable the API answers `503`; it never authorises from stale state.
- **Central validation** (`middleware/requireAuth.ts`): cookie -> session -> user still exists (else the session is revoked)
  -> `request.userId`. The client can never choose the user id.
- Login/register always create a **new** id (no session fixation) and revoke the previous one of that browser.
  Multiple concurrent sessions per user are allowed. `POST /logout` revokes server-side and clears the cookie.

## Cookies
| | development | production |
|---|---|---|
| session | `monitorae_session` | `__Host-monitorae_session` |
| CSRF secret | `monitorae_csrf` | `__Host-monitorae_csrf` |
| attributes | HttpOnly, SameSite=Strict, Path=/, no Domain | + `Secure` (and `__Host-` prefix) |

## CSRF and Origin
- `@fastify/csrf-protection` (cookie mode, signed secret cookie, HMAC key derived from `AUTH_TOKEN_SECRET`).
- The token is **bound to the session context** (hash of the session cookie, or `anonymous`): a token obtained before login is
  useless after it, and a token from another browser/session is rejected. The frontend therefore refetches it after each
  login/logout.
- Required (header `X-CSRF-Token` only; never body/query) on **every** `POST/PUT/PATCH/DELETE` under `/api`, **including
  login, register and logout** (login CSRF).
- If the browser sends `Origin`, it must be in `CORS_ORIGINS` for unsafe requests **and** for `GET /api/auth/csrf`
  (no token is issued to other origins). Requests without `Origin` (non-browser clients) still need a valid token.
- CORS: explicit allow-list, `credentials: true`, never a wildcard or reflected origin; allowed headers `Content-Type`, `X-CSRF-Token`.
- All `/api` responses carry `Cache-Control: no-store`.

## Topology (Option A)
Frontend (`localhost:3000`) calls the Fastify API (`localhost:3001`) directly. They are the same *site* (ports do not
matter), so `SameSite=Strict` cookies are sent. **In production the frontend and API must share a registrable domain
(e.g. `app.example.com` and `api.example.com`) and be served over HTTPS.** If they end up on different sites, the cookie
policy (SameSite=None; Secure, or a same-origin proxy) must be revisited before launch.

## Isolation
Every endpoint query filters by `userId` and `isActive`; PUT/DELETE enforce ownership **inside the write**
(`updateMany({ where: { id, userId, isActive: true } })`), with no check-then-write window. Other users' resources answer `404`.
`userId`/`isActive` supplied by the client are ignored (zod strips unknown fields).

## Frontend
`frontend/src/lib/api.ts`: `credentials: 'include'`, `cache: 'no-store'`, CSRF token in memory only, one retry on a stale
CSRF token, and a *session epoch*: responses to requests started before a login/logout/expiry are discarded, and the
dashboard is cleared immediately on every account change. A one-time cleanup removes the legacy `monitorae.authToken`
from `localStorage`.

## Migration note
Bearer tokens issued by earlier versions stop working (no compatibility layer): users must log in again. User rows and
password hashes are untouched.

## Not covered by automated tests
Real browser behaviour (cookie delivery, SameSite, CORS preflight in a browser, UI flows) is covered only by the manual
script in [manual-browser-validation.md](manual-browser-validation.md).
