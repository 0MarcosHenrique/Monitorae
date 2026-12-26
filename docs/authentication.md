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
- Login/register always create a **new** id (no session fixation) and replace the previous one of that browser with a
  **Lua script run inside Redis** (`REPLACE_SESSION_SCRIPT` in `services/session.ts`). See "Session replacement" below for the
  exact guarantees and limits. If replacement fails the API answers **503** (or **409** on a concurrent replacement), sends
  **no cookie**, and the failure is logged without secrets (`operation`, `reason`, error type only). Only this browser's
  previous session is removed; other devices keep theirs. Multiple concurrent sessions per user are allowed.
- `POST /logout` revokes server-side and clears the cookie **only after** Redis confirmed the revocation; on failure it answers
  503, keeps the cookie and never reports a success that did not happen.
- **Register is not transactional with Redis.** The user row is written to PostgreSQL first; if the session step then fails the
  API answers 503 *without rolling the account back*. Recovery: `POST /login` with the same credentials (registering again
  answers 409 and never creates a duplicate; `email` is unique). The UI tells the user the account may exist.

## Session replacement (Lua) - what is and is not guaranteed
Redis scripts are atomic (no other command runs in between) but **have no rollback**: a command that fails inside the script
leaves earlier writes in place. The script therefore checks every result (`redis.pcall`) and **undoes explicitly**:

1. `GET` the marker `monitorae:session-replaced:<sha256(previous id)>`. **The marker only identifies the attempt; it is never proof of
   success.** If it equals this attempt's hash the call is a *resend* (ioredis resends unfulfilled commands after a reconnect - also
   commands that already timed out client-side), and the verdict is derived from the real state, atomically, in the same execution:

   | NEW session | PREVIOUS | answer |
   |---|---|---|
   | exactly this attempt's payload | gone | `OK` (no side effects) |
   | gone | gone | `ERR_REPLAY_GONE` - revoked meanwhile; **never recreated** (reason `replay_revoked`) |
   | gone or this attempt's payload | still present | not a success: the attempt is undone and confirmed (`ERR_REPLAY_INCOMPLETE`, reason `replay_incomplete`; `ERR_COMP` if undo is impossible) |
   | a different payload | any | `ERR_REPLAY_INCONSISTENT` (reason `state_inconsistent`): nothing is overwritten or removed |

   The NEW key (script and TypeScript cleanup alike) is only ever removed if its content is *exactly* this attempt's payload; the
   marker only if it holds this attempt's hash. An empty (inert) marker is treated as absent.
2. `TYPE previous` must be `none` or `string`. If the previous session is already gone **and** a marker from another attempt
   exists, the answer is `CONFLICT` (HTTP **409 `Session replacement conflict`**): two concurrent logins from the same cookie never
   produce two valid sessions; the loser gets no cookie and retries.
3. `SET new EX ttl NX`, then `SET marker <hash of new> EX 120`, then `DEL previous`. If the marker or the `DEL` is refused,
   the new key is removed (`UNLINK`, else `DEL`, else an inert empty value with a 1 ms TTL), the removal is **confirmed**, and the
   previous session stays untouched (`503`, reason `revoke_failed_compensated`). If even that cannot be confirmed the script
   answers `ERR_COMP`: the API logs `session_compensation_failed`, tries one more `UNLINK`, still answers `503` and never a success.

Transport failures (timeout, dropped connection) are **ambiguous** - the script may or may not have run. The store then re-reads
`new`, `previous` and the marker (`MGET`, up to 3 attempts) and only reports success when the new record is the expected one,
the previous one is gone **and** the marker equals this attempt's hash (the mere existence of the new key proves nothing).
Otherwise: nothing applied -> `503`; inconsistent -> the new key is discarded and `503`; verification itself failing -> `503`
("unverified"). No cookie is ever issued without that confirmation.

Real limits (availability, never unauthorised access):
- If Redis keeps a command queued/in-flight beyond the client timeout and the verification also cannot reach Redis, the
  command may be applied *after* the 503: the previous session is gone and a new one exists that nobody knows (no cookie was
  issued). The user simply logs in again; the orphan expires at the absolute TTL.
- If the undo is impossible (e.g. ACL denies `DEL`, `UNLINK` and `SET` at once) the state is **indeterminate**: an unreachable orphan
  NEW key and this attempt's marker remain (until the TTL / 120 s), the PREVIOUS session is still valid, the answer is `503`
  (`compensation_failed`, warning `session_compensation_failed`) and **never** a success - not even if ioredis resends the command
  (the resend sees PREVIOUS still present and refuses). Once removal works again, a resend or a new login clears what is provably this attempt's.
- The marker keys (`monitorae:session-replaced:*`) live at most 120 s, hold only a hash, and are **not** matched by the
  global-revocation pattern `monitorae:session:*` (they cannot authenticate anyone).
- Everything above relies on Redis being a single logical instance (no cluster/failover guarantees were assumed or tested).
Tested against a real disposable Redis (ACL denial, TCP proxy for drops/delays, 50-round concurrency): `tests/session-replace.integration.test.ts`.

## Who may write the session cookie (01B.9, SKY-02)
A browser applies the `Set-Cookie` of **any** response that reaches it, however late, whatever the JavaScript later does with the
body. So an old response can undo a newer login. The server therefore distinguishes:
- **Explicit transitions** (the only ones that emit a session `Set-Cookie`): `POST /register` and `POST /login` (create/replace),
  `POST /logout` (clear, after the revocation was confirmed).
- **Passive responses** (`requireAuth`: missing/expired/revoked session, deleted user; `GET /me`; every private route): answer
  `401` **without any `Set-Cookie`**. The session is still validated in Redis on every request; a deleted user's session is revoked.
  An invalid cookie simply stays in the browser until it expires or the next login/registration replaces it (login with a stale
  cookie works: the session store accepts a well-formed previous id whose session no longer exists, `OK_NO_PREVIOUS`).
  Test: `tests/session-cookies.integration.test.ts` (including a static check that only `routes/auth.ts` writes the cookie).

Explicit transitions are serialised in the frontend (`runAuthTransition`, `frontend/src/lib/api.ts`):
- With **Web Locks** (`navigator.locks`, lock `monitorae-auth-transition`) login, register and logout of all tabs of the profile run
  one at a time, and the lock is held until the HTTP response has been read **and** the local state/epoch updated. The response (and its
  `Set-Cookie`) of a transition can therefore not arrive after another transition started.
- **Time budget inside the lock (01B.11):** the task (CSRF fetch + request + reading the body) shares ONE `AbortSignal` of 15 s; the
  revalidation `GET /me` that follows a failure is bounded by 5 s; every `GET /me` also has its own 8 s timeout. So the lock is held for
  at most ~20 s and no network call inside it can stay pending. Waiting for another tab's lock longer than 30 s gives "Another
  authentication change is in progress" and sends nothing. The lock is released on success, error, timeout and cancellation.
- **Aborting does not cancel the server.** An aborted login/register/logout may already have been (or may still be) executed; its
  response is discarded by the browser (a `Set-Cookie` that arrived with the headers before the abort is real, one that did not is never
  applied). The outcome is *indeterminate*: nothing is repeated automatically and the identity is revalidated from `/me`. A late
  operation only acts on the cookie it was sent with, so it cannot revoke a later session (it can leave an unreachable orphan session
  until its TTL). Observed in a real browser: `tests/browser/auth-races.browser.test.ts`.
- **409 `Session replacement conflict`:** after an aborted login whose server side did complete, the browser may still hold the replaced
  cookie and the Redis marker rejects another replacement from it until the marker expires (at most ~2 minutes; not a fixed wait). The UI
  says "A previous sign-in may still be completing. Please wait up to about two minutes before trying again." It never retries, logs out
  or clears cookies by itself, and the Redis concurrency control is not bypassed. A safer automatic recovery was considered (an idempotent
  logout to clear the dead cookie) and left out on purpose: it is a cookie write outside the user's intent.
- **Without Web Locks** the client serialises only inside one tab and **does not claim cross-tab ordering**: a late logout/login
  response from another tab may still replace the cookie (a late logout leaves the browser signed out; a late older login leaves the
  *older* session in the cookie). The system stays fail-closed - `/me` is the truth, a tab whose identity differs is refused by
  `X-Auth-Context` (409) or cancelled, and the user signs in again - but ordering is not guaranteed. Every failed/aborted transition
  also revalidates `/me`.
- Because the failure of a transition is ambiguous (the server may have executed it), the client never repeats a login/logout automatically.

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
- **The context is mandatory on `/api/endpoints*`** (sent by the client as `X-Auth-Context`), evaluated after the session:
  | situation | answer |
  |---|---|
  | no cookie / invalid or expired session (with or without the header) | **401** |
  | valid session, header absent | **428 `Session context required`** |
  | valid session, header does not match the cookie's session | **409 `Session context changed`** |
  | valid session, matching header | normal CSRF/ownership/authorization flow |
  Explicit exceptions: `POST /login`, `POST /register`, `GET /csrf` and `GET /me` (that is how the client learns the context).
  `POST /logout` validates the header only when both a header and a cookie are present (mismatch -> 409, so a stale tab cannot log
  out another account; no cookie -> idempotent 200). The CSRF check still runs first (403), so a stale tab usually sees 403, refreshes
  its token and then gets the 409 on the retry with its original context. The context never replaces the cookie, CSRF or ownership.
- CSRF retry: only on `403 Invalid or missing CSRF token` (raised before the handler), once, resending the **original**
  context. If the epoch or the context changed meanwhile the operation is cancelled (`StaleSessionError`) and the user must act again.
- Tabs: `BroadcastChannel('monitorae-auth')` carries only `{type, version, sender}` (no cookies, ids, context, tokens, passwords or
  data). A receiving tab bumps its epoch, drops its CSRF token, clears private data, and revalidates `/me`; it never rebroadcasts
  (no loops). `visibilitychange` also revalidates `/me`. Without BroadcastChannel the 409 and the visibility check still keep
  tabs safe, just a little later.

## Frontend
`frontend/src/lib/api.ts`: `credentials: 'include'`, `cache: 'no-store'`, CSRF token in memory only, one retry on a stale
CSRF token, an *identity state* (`unresolved` -> `resolved` -> `stale`) and a *session epoch*: responses to requests started before a login/logout/expiry are discarded, and the
dashboard is cleared immediately on every account change. A one-time cleanup removes the legacy `monitorae.authToken`
from `localStorage`.

Identity initialisation: after a reload the context is unknown, so every private call (`/api/endpoints*`) first awaits **one shared**
`GET /api/auth/me` (`ensureIdentity`, single-flight; an answer that crosses an auth change is discarded and asked again). Signed out
-> the call fails locally with a synthetic 401 (no network, no CSRF token). A mutation is **never** sent with a null/unknown context.
When another tab changes the authentication the identity becomes `stale`: the next call revalidates; reads continue under the new
context, a mutation started under the old identity is **cancelled** (not re-sent) and the user acts again. A 409 or 428 from the server
is treated the same way. If `/me` fails (503/network) nothing private is sent and the next call tries again.

## Migration note
Bearer tokens issued by earlier versions stop working (no compatibility layer): users must log in again. User rows and
password hashes are untouched.

## Not covered by automated tests
Real browser behaviour (cookie delivery, SameSite, CORS preflight in a browser, UI flows) is covered only by the manual
script in [manual-browser-validation.md](manual-browser-validation.md).
