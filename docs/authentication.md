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
- Login/register always create a **new** id (no session fixation) and replace the previous one of that browser
  **atomically**: one Redis `MULTI/EXEC` does `SET new` + `DEL previous`. If it fails (Redis down, command refused) the API
  answers **503**, sends **no cookie** and changes nothing: the browser keeps its previous session, no orphan is left, and the
  failure is logged without secrets (`operation`, error type only). Only this browser's previous session is removed; other
  devices keep theirs. Multiple concurrent sessions per user are allowed.
  Ambiguous case (connection lost after `EXEC` but before the reply): the new session may exist while the browser never
  received its id. Nobody knows that id, so it is unreachable and expires with the TTL; the previous session may already be gone
  (the user just logs in again). There is no compensation step that could itself fail.
- `POST /logout` revokes server-side and clears the cookie **only after** Redis confirmed the revocation; on failure it answers
  503, keeps the cookie and never reports a success that did not happen.
- **Register is not transactional with Redis.** The user row is written to PostgreSQL first; if the session step then fails the
  API answers 503 *without rolling the account back*. Recovery: `POST /login` with the same credentials (registering again
  answers 409 and never creates a duplicate; `email` is unique). The UI tells the user the account may exist.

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

## Identity consistency (tabs, retries)
- `GET /me`, login and register return `contextId` = HMAC(server key, session id). It does not reveal the id, cannot
  authenticate anyone and changes with every new session.
- The client sends it as `X-Auth-Context` on every authenticated request (including logout). Before any handler (and before the
  CSRF check) the server compares it with the context of the *current cookie*; a mismatch (other account in another tab, logout
  elsewhere, cookie gone) answers **409 `Session context changed`** and nothing runs. It is an extra precondition, never a
  replacement for the cookie, CSRF or ownership checks, and it is optional so non-browser clients keep working.
- CSRF retry: only on `403 Invalid or missing CSRF token` (raised before the handler), once, resending the **original**
  context. If the epoch or the context changed meanwhile the operation is cancelled (`StaleSessionError`) and the user must act again.
- Tabs: `BroadcastChannel('monitorae-auth')` carries only `{type, version, sender}` (no cookies, ids, context, tokens, passwords or
  data). A receiving tab bumps its epoch, drops its CSRF token, clears private data, and revalidates `/me`; it never rebroadcasts
  (no loops). `visibilitychange` also revalidates `/me`. Without BroadcastChannel the 409 and the visibility check still keep
  tabs safe, just a little later.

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
