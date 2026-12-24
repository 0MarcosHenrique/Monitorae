# Manual browser validation (01B)

Playwright is intentionally not used. Run these checks in a real browser (Chrome/Edge DevTools).

## Setup
1. `docker compose up -d --build backend frontend` (keeps volumes; no `down -v`). Open http://localhost:3000.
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
