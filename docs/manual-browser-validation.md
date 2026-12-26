# Manual browser validation (01B)

Playwright is intentionally not used. Run these checks in a real browser (Chrome/Edge DevTools).

## Setup
1. `docker compose up -d --build backend frontend` (keeps volumes; no `down -v`). Open http://localhost:3000.
   **Known local-env caveat:** the backend container keeps an anonymous `node_modules` volume from its first creation, so after
   a dependency change the rebuild alone leaves the new packages missing and the backend crash-loops with `MODULE_NOT_FOUND`.
   Fix without touching data: `docker exec monitorae-backend npm install --no-save`, then `docker restart monitorae-backend`.
   (Alternative: `docker compose up -d --build --renew-anon-volumes backend`, which recreates only that anonymous volume.)
2. Open DevTools -> Application -> Storage and Network. Use two profiles (or one normal + one private window) for A/B.

## Checks (mark pass/fail)
1. **Register user A.** Application -> Cookies (`localhost`): `monitorae_session` is **HttpOnly**, SameSite **Strict**, Path `/`;
   `monitorae_csrf` HttpOnly. Local Storage / Session Storage contain **no** session, token or CSRF value.
2. **Console:** `document.cookie` does not list `monitorae_session`/`monitorae_csrf`.
3. **Network:** requests to `:3001` carry the cookie (no `Authorization` header); POST/PUT/DELETE carry `X-CSRF-Token`.
   Responses to `/api/*` have `Cache-Control: no-store`.
4. **Reload the page** while logged in: still signed in, monitors listed.
5. **Create, edit, run check, delete** a monitor: all work.
6. **Logout:** cookie disappears; dashboard empties at once; reload shows signed-out state.
   Replay: copy the old cookie value before logout, restore it afterwards (Application -> Cookies) and reload -> still signed out (revoked on the server).
7. **Account switch:** log in as A, create "A-monitor"; log out; register/log in as B -> B sees **none** of A's data, not even briefly.
8. **Isolation via URL:** as B open `/endpoints/<A's endpoint id>` -> "Endpoint not found".
9. **Expiry:** set `AUTH_TOKEN_TTL_SECONDS=60`, rebuild backend, log in, wait > 60 s, click "Run check" -> UI returns to signed-out with
   "Your session expired" (no reload loop).
10. **Redis down:** `docker compose stop redis` -> pages show API errors (503), never other users' data; `docker compose start redis` recovers.
11. **Cross-origin:** from the console of another origin (e.g. https://example.com) run
    `fetch('http://localhost:3001/api/endpoints',{credentials:'include'})` -> blocked by CORS; and
    `fetch('http://localhost:3001/api/auth/logout',{method:'POST',credentials:'include'})` -> blocked/403.
12. **Legacy cleanup:** put `localStorage.setItem('monitorae.authToken','x')`, reload -> the key is gone.

Record results (browser/version, date) in the PR description.

## Multi-tab checks (01B.2: BroadcastChannel + context precondition) - REAL browser, two tabs of the same profile
13. **Logout in tab 1:** within ~1 s tab 2 clears its monitors and shows "signed out" ("You were signed out in another tab.").
    Re-check with tab 2 in the background: switching back to it must also revalidate.
14. **Account switch (A -> B in tab 1):** tab 2 clears A's data at once and then shows B ("Signed in as B (changed in another tab)").
    Never a state where the header says A and the list belongs to B.
15. **Stale tab acting:** in DevTools of tab 2, block `BroadcastChannel` (or set `window.BroadcastChannel = undefined` before load) and
    repeat 14. Click "Run check"/"Create" in tab 2: nothing is created (the request is either **not sent** because the client
    re-validates `/me` first, or answers **403/409**), and the panel says "Your session changed in another tab. Nothing was sent...".
    After the message, tab 2 shows B.
16. **In-flight response:** start "Run check" in tab 1 and log out right away: the dashboard stays empty (no late repaint).
17. **Redis down (`docker compose stop redis`):** Logout -> message "Could not log out" and still signed in; Login -> "Service unavailable"
    and the previous session remains; `docker compose start redis` recovers. Register while Redis is down -> "Your account may have been
    created: try signing in" and a later login works (no duplicate account).
18. **Network tab:** authenticated requests carry `X-Auth-Context`; login/register/me/csrf do not. The value is not the cookie.
19. **Channel payload:** in tab 1 console run `new BroadcastChannel('monitorae-auth').onmessage = e => console.log(e.data)` in tab 2,
    log in/out in tab 1: only `{type, version, sender}` appears.

## 01B.5 checks (real browser)
20. **Reload with a session:** hard-reload the dashboard while signed in. In the Network tab the **first** private call
    (`/api/endpoints`) must appear only AFTER a single `GET /api/auth/me`, and it carries `X-Auth-Context`. There must be no `428` and
    exactly one `/me` even though the dashboard, the form and the account panel all load.
21. **Reload signed out:** sign out, reload: `/me` answers 401 and **no** request to `/api/endpoints` is sent (the list stays empty/"sign in").
    Try to create a monitor while signed out: no network request leaves; the form shows the usual error.
22. **Missing context (curl or DevTools "copy as fetch" without the header):** `GET /api/endpoints` with the session cookie but no
    `X-Auth-Context` -> **428**; with a wrong value -> **409**; without cookie -> **401**.
23. **Two quick logins:** with the same browser, submit login twice at once (two tabs, same account): one succeeds, the other shows
    "Another sign-in from this browser was in progress. Try again." and the browser ends with exactly one working session.
24. **Redis ACL/partial failure** is covered by `tests/session-replace.integration.test.ts` on a disposable Redis; do not alter the dev Redis ACL.

## 01B.9 checks (SKY-01 / SKY-02) - real browser, real app
25. **Stale cookie stays, login works:** sign in, then revoke the session in Redis (or wait for expiry). Reload: the UI shows signed out, DevTools -> Application -> Cookies still shows the old session cookie (the server no longer clears it on 401). Log in: the cookie is replaced and the dashboard loads.
26. **Old 401 vs new login (two tabs):** in tab 1 use DevTools -> Network "Offline/throttle" or a breakpoint to hold a private request; log in in tab 2; release tab 1. Tab 2 must stay signed in (cookie unchanged, `/me` 200).
27. **Logout and login from two tabs:** start logout in tab 1 with Network throttled to "Slow 3G"; click login in tab 2 meanwhile. With Web Locks (any current Chrome/Edge/Firefox/Safari) tab 2 waits and ends signed in; check Application -> Cookies and `/me`.
28. **Browser without Web Locks (or `delete navigator.locks` before load):** repeat 27. A late logout may leave the browser signed out; the page must say so (fail closed), never act as another user. Do not report cross-tab ordering as guaranteed in this mode.
The scripted version of 25-28 is `tests/browser/auth-races.browser.test.ts` (no UI; real `api.ts`).
