# SSRF — Destination policy (Security 01C.1)

Status: **policy (01C.1), protected connector (01C.2), checker integration (01C.3) and API/worker/alert hardening (01C.4) implemented.** `backend/src/security/destinationPolicy.ts` is a pure module (no I/O, no DNS, no dependencies) and `backend/src/security/outboundHttp.ts` is the connector built on it (Node built-ins only). Since 01C.3 `runHealthCheck` (manual checks and the worker) goes through the connector. API validation, quotas and alerts are still pending (see the roadmap at the end).

## 1. Decisions

| Decision | Rationale |
| --- | --- |
| Monitorae is a **public API monitor**: only public HTTP/HTTPS destinations. | The backend runs next to Postgres, Redis and (in production) cloud metadata endpoints. Any destination the worker can reach but the user cannot is an SSRF target. |
| **No flag, setting or per-user option enables private networks.** | A flag becomes the first thing an attacker asks for. Monitoring private services is deferred to future isolated agents that run inside the customer's network, never in this backend. |
| **Fail closed.** | Anything that cannot be classified with certainty (malformed IP, odd host spelling, empty DNS answer, unknown address block) is rejected. |
| **No embedded credentials** (`user:pass@host`). | They were stored, echoed by the API, sent as Basic auth and copied to alert messages (finding S5). Authentication belongs in dedicated fields in a later step. |
| Classification is by **"globally reachable"**, not "is it RFC 1918". | RFC 1918 alone misses CGNAT (100.64/10, used by Alibaba metadata at 100.100.100.200), link-local (169.254.169.254), benchmarking, documentation, multicast, NAT64, 6to4, Teredo, etc. |

## 2. Classification rules

### Syntax step — `validateDestinationUrl(input)`

Applied in this order; the first failing rule decides the code. Messages never echo the input.

1. Must be a string, non-empty, ≤ 2048 characters (`INVALID_INPUT`, `URL_TOO_LONG`).
2. No control characters, whitespace, invisible/zero-width characters or backslash (`FORBIDDEN_CHARACTERS`). The WHATWG parser silently strips tabs/newlines and treats `\` as `/`, which would let the validator and the HTTP client disagree about the host.
3. Must start with `http://` or `https://` — other schemes are `UNSUPPORTED_PROTOCOL`; `http:example.com`, `http:/x`, `//x` are `INVALID_URL` (the parser would accept some of them).
4. `@` anywhere in the authority → `CREDENTIALS_NOT_ALLOWED` (also covers `example.com@127.0.0.1`).
5. `%` in the raw host → `INVALID_HOST` (the parser would percent-decode it: `exa%6dple.com`, `127%2e0.0.1`).
6. Parsed with `new URL`; failure → `INVALID_URL`.
7. **IPv6 literal**: classified with the IP rules below; IPv4-mapped forms are always rejected.
8. **IPv4 literal**: the raw text must already be canonical dotted-decimal, otherwise `AMBIGUOUS_HOST`. This rejects `2130706433`, `0x7f000001`, `0177.0.0.1`, `127.1`, fullwidth/circled digits and `。` dots — even when they point at a public address — because the parser's normalisation is exactly what a bypass relies on. Then classified with the IP rules.
9. **Names**: ASCII/punycode labels (1–63 chars, letters/digits/hyphen/underscore, no leading/trailing hyphen, no empty label), total ≤ 253, **at least two labels** (single-label names such as `redis`, `backend`, `localhost` are Docker/LAN names → `AMBIGUOUS_HOST`), TLD must not be numeric, TLD must not be in `RESERVED_TLDS` (`localhost`, `local`, `localdomain`, `internal`, `intranet`, `lan`, `home`, `corp`, `private`, `invalid`, `test`, `example`, `onion`, `arpa`) → `RESERVED_HOSTNAME`. One trailing dot is stripped; two are `INVALID_HOST`. IDN is converted to punycode by the parser.
10. Port: 1–65535, and not in `BLOCKED_PORTS` (see §3).
11. Result: normalised URL without fragment, hostname (no brackets, no trailing dot), `hostKind` (`name` / `ipv4` / `ipv6`), effective port, `ip` (for literals).

### Address step — `classifyIpAddress(address)`

Strict parsing (no leading zeros, no short forms, no zone ids, no brackets, no CIDR). Invalid → `invalid-address` (not public).

**IPv4 blocked** (everything else is public): `0.0.0.0/8`, `10/8`, `100.64/10`, `127/8`, `169.254/16`, `172.16/12`, `192.0.0.0/24`, `192.0.2/24`, `192.31.196/24`, `192.52.193/24`, `192.88.99/24`, `192.168/16`, `192.175.48/24`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `224/4`, `240/4` (includes `255.255.255.255`).

**IPv6**: allow-list — public only inside `2000::/3`, minus `2001::/23` (IETF protocol, incl. Teredo), `2001:db8::/32` and `3fff::/20` (documentation), `2002::/16` (6to4). Everything outside `2000::/3` is rejected (`::`, `::1`, IPv4-compatible `::a.b.c.d`, **IPv4-mapped `::ffff:0:0/96`**, NAT64 `64:ff9b::/96` and `64:ff9b:1::/48`, discard `100::/64`, ULA `fc00::/7`, link-local `fe80::/10`, site-local `fec0::/10`, multicast `ff00::/8`, and unallocated space).

IPv4-mapped addresses are **always** rejected, even when they embed a public IPv4: a literal in that form has no legitimate use for a public monitor and is a common bypass shape. (The *connector* separately canonicalises `::ffff:a.b.c.d` socket addresses back to IPv4 when comparing — see `canonicalIpAddress`.)

### DNS step — `validateResolvedAddresses(addresses)`

All-or-nothing: the answer is accepted only if **every** address is public (a public+private mix is rejected: otherwise an attacker-controlled name returns one of each and wins a race). Empty answer → `NO_ADDRESSES`. Returns the deduplicated canonical list, which is what the connector may connect to.

### Connect step — `isApprovedRemoteAddress(approved, remote)`

Compares the socket's real `remoteAddress` against the approved list after canonicalisation (case, zero padding, `::ffff:` prefix). To be used by the future connector after connect.

## 3. Port policy

Default: **any port 1–65535 is allowed except a deny-list.** Ports 80/443 are the defaults; 8080, 8443, 3000, 5000, 8000, 9000 etc. stay allowed because real APIs run on them.

Blocked (`BLOCKED_PORTS`): the WHATWG Fetch "bad ports" list (browsers refuse these because they speak non-HTTP protocols that can be tricked by an HTTP request: 1, 7, 9, 11, 13, 15, 17–23, 25, 37, 42, 43, 53, 69–79, 87, 95, 101–115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512–515, 526, 530–532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665–6669, 6679, 6697, 10080) plus datastore/admin ports (1433, 1521, 2375, 2376, 2379, 2380, 3306, 3389, 5432, 5900, 5985, 5986, 6379, 9042, 9092, 9200, 9300, 11211, 27017).

- **Security**: stops using Monitorae as an HTTP-smuggling client against SMTP, Redis, Memcached, Docker API, databases, etc. — including on *public* hosts, where it would otherwise turn the monitor into a port scanner/attack relay.
- **Compatibility impact**: a public API served on one of those ports (e.g. a public Elasticsearch on 9200, other ports such as 8089 stay allowed) will be rejected. Port 0 and out-of-range ports are invalid. A deny-list was chosen over an allow-list (80/443/8xxx only) to avoid breaking legitimate custom ports; the allow-list alternative is stricter but would reject many valid APIs — it can be adopted later if usage data supports it.
- The port is not a substitute for address validation: it only narrows the protocols reachable on public hosts.

## 4. Compatibility and limitations

- **Existing monitors** that target private/loopback/single-label/reserved-TLD hosts, blocked ports, credentials in the URL, or alternative IPv4 spellings will be rejected once the policy is wired into the API (step 3) and runtime (step 2/4). The dev DB currently has 3 active monitors (httpbin.org ×2, api.github.com), none with credentials. A report of non-compliant rows (read-only) is planned before enforcing on stored data.
- **Public-looking names that resolve to private IPs** (`127.0.0.1.nip.io`, `localtest.me`, attacker-controlled A records, DNS rebinding) **cannot be caught lexically.** The syntax policy accepts them; only DNS-time validation plus connection-time verification (the connector, §5) can stop them. This module alone is therefore **not sufficient protection**.
- Hostname-literal public IPs are allowed (`http://8.8.8.8/`), but only in canonical dotted form.
- IPv6 allow-list is restricted to `2000::/3`; future IANA allocations outside it would be rejected until the table is updated (fail closed).
- The tables are static copies of the IANA special-purpose registries; they must be reviewed periodically.
- No Unicode normalisation beyond what the WHATWG parser does; non-ASCII hosts end up as punycode and are then validated as names. Homograph/phishing lookalikes are not an SSRF concern and are not handled.

## 5. Design of the protected connector (implemented in 01C.2, see §9)

Goal: an HTTP client for the worker and `POST /:id/check` that cannot reach non-public addresses even under DNS tricks, redirects or reused sockets. A custom `lookup` alone does **not** achieve this (see item 4); each point below is required.

1. **Resolve and validate every address.** The connector resolves the hostname itself (`dns.lookup(host, { all: true, verbatim: true })` or a resolver with both A and AAAA), then calls `validateResolvedAddresses`. One non-public address rejects the whole target. IP literals skip DNS but pass `classifyIpAddress` again.
2. **Connect only to an approved IP.** Open the socket to one of the approved addresses (try them in order, no re-resolution) instead of letting the client resolve the name again. A `lookup` hook that returns the pre-approved list is acceptable as the mechanism, never as the only control.
3. **Verify the effective connected address.** After `connect` (and before writing the request), read `socket.remoteAddress` and check `isApprovedRemoteAddress`. Destroy the socket on mismatch. This covers happy-eyeballs/multi-address behaviour, agent bugs and any path that bypasses `lookup`.
4. **Preserve hostname, TLS and SNI.** Connect to the IP but send `Host: <original hostname[:port]>`, set TLS `servername` to the original hostname, and verify the certificate against the hostname (never disable verification, never validate against the IP).
5. **DNS rebinding / TOCTOU.** Resolution and connection use the same single answer; there is no second lookup between validation and connect. Do not cache validated answers across requests beyond a short TTL, and never trust an earlier "this host was fine" verdict from the API layer — validation is repeated at every execution.
6. **Redirects: manual, revalidated per hop.** `maxRedirects: 0` in the client; the connector follows `Location` itself, a small limit (≤ 3–5), re-running the whole pipeline (syntax policy → DNS → connect → remote-address check) on **each** hop. Resolve `Location` against the current URL, reject non-http(s) targets (`file:`, `ftp:`, `gopher:` …) and decide explicitly about https→http downgrade (default: refuse). A redirect to a non-public destination is a failed check, reported generically.
7. **Cross-protocol redirect protection.** Allowed protocol transitions are only http→http, http→https, https→https; each hop's port goes through the port policy, so a redirect to `http://public-host:6379/` is refused.
8. **No proxy or environment bypass.** Disable proxies explicitly (`proxy: false` / agent without proxy), ignore `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`, and do not use `NODE_EXTRA_CA_CERTS`-style overrides for per-monitor behaviour. A proxy would move DNS and connection outside the checks above.
9. **Connection reuse control.** Keep-alive sockets are keyed by (user, host, ip, port) at most; the simplest safe default is a fresh agent per check with `keepAlive: false`. A reused socket skipped `lookup` entirely, so reuse across different validated targets or users is forbidden; if pooling is ever added, re-verify `remoteAddress` per request and never share pools between users.
10. **Body limits (compressed and decompressed).** Stream the response; abort once the raw bytes exceed a cap, and again when the decompressed bytes exceed a cap (gzip/deflate/br bombs). Header size limit too. Only keep the bytes needed (status, a short truncated body if the feature stores one).
11. **Total deadline.** One `AbortController` covers DNS, connect, TLS, redirects, headers and body with a wall-clock budget; the axios `timeout` is idle-based (a 6.5 s drip passed a 1.5 s timeout, finding S7) and is not sufficient.
12. **Isolation between users' monitors.** No shared mutable state (cookies, agents, caches, DNS answers keyed only by hostname) across users; per-user quotas (monitors, minimum interval, max timeout, URL length) and bounded worker concurrency so one user cannot exhaust the worker. Error messages stored/returned are generic classes (`blocked destination`, `timeout`, `connection failed`) — no resolved IPs, ports or socket errors (removes the port-scan oracle S4).

Candidate implementations: Node `http`/`https` with a custom `Agent` (`createConnection` hook) or `undici` with a `connect` function — a dependency decision for step 2 (needs approval). `net.BlockList` exists natively but the module keeps its own explicit tables so the rules are reviewable and tested.

## 6. Remaining risks after this step

- Policy is not enforced anywhere yet: S1–S9 remain exploitable until steps 2–4 land.
- Wildcard/rebinding DNS names are accepted by the syntax step.
- Method/header/body customisation (S2), credentials-in-URL stored data (S5), response size (S6), idle timeout (S7), quotas (S8) and worker concurrency (S9) are untouched.
- Alerts still copy URLs verbatim until redaction is added.

## 7. Roadmap

1. **01C.1** — policy module, vectors, docs.
2. **01C.2 (done)** — protected connector (§9) with tests.
3. **01C.3 (done)** — checker integration, c-ares DNS, truncating body mode (§10).
3. 01C.3 — API validation with the policy, quotas and limits (URL length, interval, timeout), restrict method/headers/body.
4. 01C.4 — worker hardening: concurrency, deadlines, generic errors, URL redaction in alerts, response-body policy.
5. 01C.5 — read-only report of existing rows that violate the policy, migration plan, end-to-end tests.

## 8. Tests

`backend/tests/destinationPolicy.test.ts` — 289 deterministic test cases: 182 URL vectors, 90 address vectors, DNS-answer and remote-address checks, idempotence of normalisation, no-echo of input in messages, and the "syntactically valid ≠ allowed" assertions.

## 9. Protected connector (01C.2)

`backend/src/security/outboundHttp.ts` — `outboundHttp.request({ url, method?, headers?, body?, signal?, limits?, followRedirects?, readBody? })`. No call site yet.

### 9.1 Review of the address tables (01C.2 §1)

Checked against the IANA IPv4 and IPv6 Special-Purpose Address Registries (deterministic static tables, no I/O):

- **IPv4**: every non-global block in the registry is present. No false negatives found.
- **IPv6**: one false negative found and fixed: `2620:4f:8000::/48` (Direct Delegation AS112) was public while its IPv4 twin `192.175.48.0/24` was blocked → now blocked (`as112`). `2001:3::/32` (AMT), `2001:4:112::/48` (AS112-v6), `2001:2::/48` (benchmarking), `2001:10::/28`, `2001:20::/28`, `2001:30::/28` (ORCHID/Drone ID) all fall inside the blocked `2001::/23` (verified by vectors). `100:0:0:1::/64` (dummy prefix), `5f00::/16` (SRv6 SIDs), SIIT `::ffff:0:0:0/96`, and everything else outside `2000::/3` are rejected by the allow-list.
- **Deliberate false positives** (blocked although IANA marks them "globally reachable"; no product decision changed): `192.0.0.9/32` and `192.0.0.10/32` (PCP/TURN anycast), `192.31.196.0/24`, `192.52.193.0/24`, `192.175.48.0/24` and `2620:4f:8000::/48` (AS112/AMT anycast infrastructure), `64:ff9b::/96` (NAT64 well-known prefix) and the `2001::/23` exceptions. None is an API a customer would monitor; blocking them is the conservative reading of "fail closed".
- **Known gap by nature** (cannot be solved with tables): operator-specific NAT64/DNS64 prefixes and ISATAP interface IDs inside public IPv6 prefixes. They require the host to be configured with such a translator; the deployment must not use DNS64.
- 36 new vectors added (325 policy test cases). Classification and port policy remain pure functions of their input: same input → same output, no clock, no I/O.

### 9.2 Architecture

One request = one loop of **hops** (initial URL + redirects). Each hop is independent and runs the full pipeline:

1. `validateDestinationUrl(url)` — syntax, scheme, credentials, host form, port policy.
2. **DNS** — own resolver (`dns.lookup(all, verbatim)`), called **once per hop**, raced against the deadline. Every answer goes through `validateResolvedAddresses`; one non-public address (or an empty answer) refuses the whole name. IP literals go through the same address policy.
3. **TCP** — `net.createConnection({ host: <approved IP> })` with a `lookup` that always fails, so the Node never resolves a name. Up to 4 approved addresses are tried in order; no re-resolution.
4. **Remote address check** — `socket.remoteAddress` must equal the address that was approved (`isApprovedRemoteAddress`, `::ffff:` tolerant) **before** TLS or HTTP bytes are written. Mismatch → `REMOTE_ADDRESS_MISMATCH`, socket destroyed.
5. **TLS** (https) — `tls.connect({ socket, servername: <original hostname> })` on the already-verified socket, `rejectUnauthorized: true`, TLS ≥ 1.2, ALPN `http/1.1`, plus an explicit `authorized` check. Certificate and SNI are validated against the hostname, never the IP.
6. **HTTP/1.1** — `http.request` with `createConnection` returning that socket, `Host` set from the normalised URL, no `Agent`, `Connection: close`, `maxHeaderSize`.
7. **Body** — stream pipeline `response → wire limiter → [gunzip|inflate|brotli] → decoded limiter → collector`.
8. All sockets are destroyed in `finally` (and on abort).

### 9.3 Connection and DNS guarantees (and the tests that demonstrate them)

| Guarantee | Evidence |
| --- | --- |
| Connection uses only the validated IP | `dns.lookup` spy shows 0 calls while connecting; server sees the peer; resolver called exactly once per hop |
| Remote address verified | test dialer that really connects but reports another `remoteAddress` → refused and **no request reaches the server** |
| No second resolution / rebinding | resolver that answers public first and private later: later request refused; no request rides on an earlier socket |
| Mixed/private/metadata/ULA/mapped answers refused whole | 12 answer shapes, 0 connections opened |
| Hostname preserved | server records `Host: public.example.com:port` and TLS SNI `public.example.com` |
| TLS verification intact | wrong-name certificate and untrusted certificate both → `TLS_FAILED`, 0 requests; no code path sets `rejectUnauthorized:false` (static test) |
| No reuse | `Connection: close`, one server connection per request, no Agent/keepAlive (static test) |
| No proxy bypass | `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY/NODE_USE_ENV_PROXY` set to a live local proxy: proxy sees 0 connections; module never reads `process.env` |
| Fail closed | DNS error/empty answer → `DNS_FAILED`; refused/unreachable → `CONNECT_FAILED` |

As the 01C.1 design warned, a custom `lookup` alone is not relied upon: the dial is by IP and the post-connect check is independent of how the address was obtained. Mutation testing confirmed the tests fail if the remote-address check, the "validate all answers" rule, the downgrade rule, the cross-origin header strip or the decoded limit is removed.

### 9.4 Redirects

Manual (`http.request` never follows). Default limit **3** (hard ceiling 5; caller may only lower). Each hop re-runs the whole pipeline (policy, DNS, connect, remote-address check, TLS). `Location` is rejected if it has control chars, whitespace or `\`; it is resolved against the current URL; only `http`/`https` survive the policy (`ftp:`, `file:`, `gopher:`, `javascript:` → `REDIRECT_BLOCKED`); credentials in the target are refused; blocked ports apply (a redirect to `:6379` is refused). **HTTPS → HTTP is refused** (`REDIRECT_DOWNGRADE`); HTTP → HTTPS is allowed. Loops are detected by the set of normalised URLs visited (`REDIRECT_LOOP`). A 3xx without `Location` is returned as the final response; `followRedirects:false` returns any 3xx unchanged.

Method/body: `303` → GET (HEAD stays HEAD); `301/302` + POST → GET; body dropped. `307/308` keep method and body **only for the same origin**; with a body and a different origin → `REDIRECT_BODY_BLOCKED`. Origin = scheme + host + port.

### 9.5 Resource limits (initial values and impact)

| Limit | Default | Hard ceiling | Rationale / impact on legitimate monitoring |
| --- | --- | --- | --- |
| Total deadline (DNS+connect+TLS+redirects+body) | 15 s | 120 s | Replaces axios' idle timeout (S7); the future caller passes the monitor's own timeout. Monitors with timeouts above the ceiling are clamped. |
| Connect timeout per address | 5 s | 30 s | Bounded by the deadline. |
| Redirects | 3 | 5 | Typical `http→https→www` chains fit. |
| Body on the wire | 1 MiB | 10 MiB | Health endpoints answer in KB; larger bodies fail with `RESPONSE_TOO_LARGE`. Use `readBody:false` for status-only checks. |
| Body after decompression | 1 MiB | 10 MiB | Stops gzip/deflate/brotli bombs (64 MiB of zeros ≈ KB on the wire is cut at 1 MiB). Stacked/unknown encodings are refused. |
| Response header block | 16 KiB | 64 KiB | Node default; `HEADERS_TOO_LARGE`. |
| Request body | 256 KiB | 1 MiB | |
| Request headers | 50 headers, 8 KiB each | | |

Streaming stops and the socket is closed at the limit (tests: a server trying to send 200 MiB is cut early and sees the connection close). Cancellation (deadline or caller `AbortSignal`) aborts the resolver wait, the connect, TLS, the request and the body read, and destroys every socket.

### 9.6 Header and credential policy

- Always set by the connector: `Host`, `Connection: close`, `Accept-Encoding: gzip, deflate, br`, `Content-Length`; defaults `User-Agent: Monitorae-HealthCheck/1.0` and `Accept: */*` (user may override those two).
- **Refused** (`HEADER_NOT_ALLOWED`): `Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `TE`, `Upgrade`, `Trailer`, `Keep-Alive`, `Expect`, `Accept-Encoding`, `Content-Encoding`, `Proxy-*`, `Forwarded`, `Via`, `X-Forwarded-*`, `X-Real-IP`, `X-Original-URL`, `X-Rewrite-URL`, `X-HTTP-Method(-Override)`, `X-Method-Override`, `X-Envoy-*`, HTTP/2 pseudo-headers. Invalid names, CR/LF/NUL or non-Latin-1 values, duplicates (case-insensitive), >50 headers or >8 KiB values → `INVALID_REQUEST`.
- **User-supplied headers** (Authorization, Cookie, API keys, any custom header) are sent to the origin the user configured and to same-origin redirects. On any cross-origin hop (different scheme, host or port) **all** of them are dropped and the connector rebuilds its own headers (see section 15; before 01C.10 this was a name blacklist that let custom headers through).
- No cookie jar: `Set-Cookie` is returned to the caller but never stored or replayed.
- Credentials never go in URLs (policy), and errors never contain URLs, headers, IPs or ports.
- The public API and the persistence of headers are **unchanged** in this step.

### 9.7 Errors

`OutboundHttpError { code, message (fixed per code), policyCode?, reason?, hop? }`, no `cause`. `reason` is a class (`loopback`, `private`, …), never an address. Connect failures, resets and refusals all collapse into `CONNECT_FAILED` (no port-scan oracle by message; timing differences remain).

### 9.8 Technology decision (dependencies)

No dependency added; the connector uses `node:http`, `node:net`, `node:tls`, `node:dns`, `node:zlib`, `node:stream`.

| | Axios 1.x (current) | Undici | Node built-ins (chosen) |
| --- | --- | --- | --- |
| Dial the validated IP and check `remoteAddress` before sending | No hook between connect and request; only an Agent `lookup`, which is not enough (reused sockets, multiple addresses) | Possible via `connect` callback | Native, full control |
| Redirects revalidated per hop | `follow-redirects` follows internally with its own agents/headers; `beforeRedirect` can only inspect | Interceptors; manual possible | Manual loop, trivial |
| Wire + decompressed limits, streaming abort | `maxContentLength` applies after buffering decisions; no separate wire limit | Possible | Native pipeline with two limiters |
| Total deadline | `timeout` is idle-based (S7) | `headersTimeout/bodyTimeout` also idle-based | One `AbortSignal` over everything |
| Proxies from env | Honoured by default (`proxy:false` needed) | Opt-in | Impossible (we own the socket) |
| Cost | existing | new dependency + API migration | none |

Axios cannot give verifiable guarantees for points 3–4 and the total deadline without re-implementing the transport; Undici could, at the price of a new dependency whose benefits (HTTP/2, pooling) conflict with the "no reuse" requirement. Built-ins were therefore preferred. Limitations of that choice: HTTP/1.1 only (no HTTP/2-only servers), serial (not parallel happy-eyeballs) address attempts, no connection pooling (every check pays DNS+TCP+TLS).

### 9.9 Remaining risks and limitations

- (01C.2 text) The connector was isolated at that point; it is now used by the checker (§10).
- (Resolved in 01C.3, §10.2) the DNS thread-pool exposure of `dns.lookup`: production now uses c-ares.
- Timing side channels (fast refuse vs slow timeout) still reveal reachability of public hosts; unavoidable for a monitor.
- Failed checks against a public host with an attacker-chosen port can still probe public hosts (blocked-port list narrows, does not remove).
- The `deps` injection (`createOutboundHttp`) exists for tests; it is guarded by a test that fails if any `src/` file other than the module references the connector, and the production instance takes no configuration. Integration must import `outboundHttp` only.
- Limits are initial and should be tuned against real monitor data.

### 9.10 Tests

`backend/tests/outboundHttp.test.ts` — 49 tests. **Real**: TCP sockets, HTTP parser, TLS with throw-away certificates generated at test time with `openssl` (skipped if unavailable), gzip/deflate/brotli, timers, aborts, the production connector against literal blocked destinations. **Simulated**: DNS (injected resolver; the real DNS is never queried), and a test-only address policy that accepts exactly `127.0.0.1` so the servers can be local; everything else uses the real policy. No internet, no internal services, no metadata endpoint is contacted.

## 10. Checker integration (01C.3)

### 10.1 How `runHealthCheck` uses the connector

`backend/src/services/checker.ts` no longer imports axios or any HTTP client. Every execution (the BullMQ worker through `processEndpointHealthCheck`, and `POST /api/endpoints/:id/check`) calls `outboundHttp.request(...)`, so the destination policy runs **at execution time** for every check, including URLs stored before the protection existed, and on every redirect hop. A blocked destination yields a normal DOWN check (`statusCode null`, `responseBody null`, fixed message) and never a connection. Public interface (`CheckerOptions`, `CheckerResult`, `runHealthCheck`) is unchanged.

Tests reach local servers by replacing `outboundHttp.request` with `mock.method(...)` inside the test (a test-cell monkeypatch). There is no environment variable, option, parameter or exported setter that relaxes the policy; static tests assert that `checker.ts` imports no HTTP client, reads no `process.env`, and that no other `src/` file builds a connector.

### 10.2 DNS and thread-pool analysis

| Option | Thread pool | Cancellable | Hosts file / nsswitch | Verdict |
| --- | --- | --- | --- | --- |
| `dns.lookup` (getaddrinfo, 01C.2) | Uses the 4-thread libuv pool shared with fs, zlib and **scrypt/pbkdf2 (authentication)**. A handful of slow lookups can stall logins. | No (deadline only frees the caller) | Honoured | Replaced |
| `dns.Resolver` (c-ares) | **Not used** | Yes (`cancel()`, wired to the deadline), own timeout/tries | Ignored | **Adopted** |
| Concurrency cap on lookups | Mitigates, does not remove | n/a | n/a | Not needed with c-ares; worker concurrency stays 1 |
| Total deadline | Orthogonal; already in place | | | Kept |

`createCaresResolver` queries A and AAAA with a fresh `Resolver` per lookup (so `cancel()` only affects that lookup), 2 s timeout × 2 tries, cancelled on abort. It fails only if neither family returns addresses; every answer then goes through the all-or-nothing validation, so a broken AAAA can never add an unvalidated address. Tests use a real local UDP DNS server: end-to-end resolution, NXDOMAIN, private/metadata/ULA/CGNAT/mixed answers, a silent server cut by the deadline, and 16 hanging lookups while `pbkdf2` keeps completing (thread pool free). Behaviour change to be aware of: names defined only in a hosts file or via mDNS/nsswitch no longer resolve (irrelevant for public monitors, and safer). Worker concurrency was **not** increased.

### 10.3 Compatibility with the previous axios behaviour

| Aspect | Result |
| --- | --- |
| Methods GET/POST/PUT/PATCH/DELETE, headers, JSON body | Preserved. Object bodies → JSON + `Content-Type: application/json`; string bodies as-is (+ `application/x-www-form-urlencoded` for POST/PUT/PATCH when none set); numeric/boolean header values are stringified; other header value types make the check DOWN ("Configuração da requisição inválida"). |
| Default `Accept` | `application/json, text/plain, */*` as axios sent (user can override). `User-Agent` is now `Monitorae-HealthCheck/1.0` (was `axios/x`). |
| Status, latency, `expectedStatus` | Preserved. Latency still includes DNS+connect+TLS. |
| `responseBody` | Same shape as axios `response.data`: JSON bodies are re-serialised compactly, text raw, empty/falsy JSON (`0`, `false`, `null`, `""`) → `null`; first 1000 characters. `expectedBodyContains` is evaluated on that stored (≤1000 chars) value, exactly as before. |
| Body always read | Yes: `responseBody` is stored for every check, so `readBody:false` was **not** adopted (it would change stored data). |
| Large bodies | Before: fully buffered (150 MB measured in 01C.0). Now: reading stops at 1 MiB on the wire or after decompression, the socket is closed and the check keeps its status (`onBodyLimit: 'truncate'`); a big healthy page is not turned DOWN by size. The strict `error` mode remains the connector default. |
| Timeout | Before: idle timeout (`timeout` ms between bytes). Now: **total deadline** of `timeout` ms (DNS to last byte), capped at 120 s. Message unchanged (`Timeout após Nms`). A slow-but-steady response that used to pass now times out at `timeout`. |
| Redirects | Before: axios followed up to 5. Now: up to 3, each hop revalidated; HTTPS→HTTP refused; cross-origin drops every user header (01C.10). |
| GET with a body | Body is dropped (axios sent it). |
| User headers | `Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Accept-Encoding`, `Proxy-*`, `X-Forwarded-*` etc. are refused (check DOWN, "Header não permitido…"). Monitors that configured them will start failing; this is intended (01C.2 §9.6). |
| Error messages | Existing texts kept (`Timeout após Nms`, `DNS não resolveu`, `Erro de conexão`); new fixed texts for blocked destinations, redirects, TLS and oversized/invalid responses. None contains a URL, address, port, header or secret. |

### 10.4 Review items checked before integrating (01C.3 §1)

- Redirect to a **public IPv6 literal** works (tested with a simulated network; `Host: [2606:4700:4700::1111]:port`).
- DNS answers are validated whole (mixed, private, ULA, CGNAT, metadata) with a real c-ares query path and with injected answers.
- The connected address is the approved one (`remoteAddress` check, 01C.2), unchanged.
- TLS still verifies hostname/certificate (01C.2 tests untouched and passing).
- **Bypass paths**: the checker has none left. The same protections hold for all methods (matrix test: GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS; redirects 301/302/303/307/308 to blocked targets). Not changed here: `alertNotifier.ts` still uses axios for Discord/Telegram webhooks (out of scope of this step; see risks).
- No inconsistency in the connector needed correction beyond the additions below.

### 10.5 Additions to the connector

`onBodyLimit: 'truncate'` (with `truncated` in the response), a manual body reader replacing the stream pipeline (backpressure, limits on the wire and after decompression, closes the socket at the limit), and the c-ares resolver as the production resolver. 01C.2 behaviour (error mode) is unchanged and its tests still pass.

### 10.6 Residual risks (after 01C.3)

- API validation still accepts any `z.string().url()` (S1 entry point): internal URLs can be *saved* (they now fail as DOWN at runtime). Quotas, interval/timeout bounds (S8) and worker concurrency (S9) are untouched.
- Alerts: `alertNotifier.ts` webhook calls still use axios; webhook URLs come from server configuration (not from monitor URLs), but the DOWN alert message still contains the monitor URL verbatim (S5 redaction pending).
- Stored monitors with a blocked URL, credentials in the URL, or forbidden headers will now be DOWN; an inventory report of such rows is planned for 01C.5.
- `expectedBodyContains` only sees the first 1000 characters (legacy behaviour, preserved on purpose).
- Timing side channels and public-host port probing (see §9.9) remain.
- Public hosts that need HTTP/2-only, or connection reuse for performance, are not supported.

### 10.7 Tests

`backend/tests/checker.test.ts` (22), `backend/tests/outboundHttp.dns.test.ts` (9), `backend/tests/checker.integration.test.ts` (7, disposable Postgres+Redis; API and BullMQ worker), plus the existing connector/policy suites. Real vs simulated is stated in each file header.

## 11. API validation, limits, worker and alerts (01C.4)

### 11.1 API validation (complementary to execution-time protection)

`validators/endpoint.ts` applies `validateDestinationUrl` to `url` on create **and** edit (only to the field being changed), with no DNS: DNS and the connected address are still validated on every execution, which remains mandatory. Credentials in URLs, private/loopback/metadata/odd-notation hosts, non-HTTP schemes, blocked ports and URLs over 2048 characters are rejected before persisting, with messages that name the rule and never repeat the input. Headers use the same policy as the connector (`security/headerPolicy.ts`): transport/proxy/routing headers are refused, `Authorization`/`Cookie`/API-key headers stay allowed for public APIs. Header and body sizes are bounded.

### 11.2 Limits (current → new, with rationale)

| Limit | Before | Now | Rationale / impact |
| --- | --- | --- | --- |
| Active monitors per user | unlimited | **25** | 25 monitors at the minimum interval = 0.83 checks/s per user. With the worker capacity below (4 slots, ~0.5 s per check ≈ 8 checks/s) about 10 users at full quota saturate one worker; scale is added with more workers. Existing users above 25 keep their monitors (never deleted) but cannot create more. |
| Minimum interval | 10 s | **30 s** | Each check holds a worker slot and may consume bandwidth on a third party's server; 30 s still detects an outage within half a minute. Existing monitors below 30 s keep running; editing them requires choosing ≥ 30 s (name-only edits still work). |
| Maximum interval | none | **86,400 s** | Bounds the BullMQ repeat period (avoids absurd values). |
| Timeout | 1 s – unlimited | **1 s – 30 s** (execution also clamps legacy values to 30 s) | A health check slower than 30 s is unhealthy by any practical standard, and a slot is never held longer than that (plus DB time). Default stays 10 s. |
| URL length | none | **2,048** | Same cap as the policy; fits every real URL. |
| Headers | unlimited | **20 headers, 4 KiB per value, 8 KiB total** | A JWT/API key is < 4 KiB; the stored job config stays small. |
| Body | unlimited | **64 KiB (JSON)** | Health-check payloads are tiny; Fastify's global 1 MiB limit still applies first. |
| `expectedBodyContains` | unlimited | **500 chars** | It is matched against the first 1,000 characters of the response. |
| Expected statuses | unlimited | **20** | |
| Manual checks | unlimited | **10 per user per minute** (Redis, atomic) + **8 in flight per API process** | A manual check runs in the API process, outside the worker's limits; 10/min covers interactive use. Over the limit: `429` + `Retry-After`; Redis unavailable: `503` (fails closed). |

All values are constants in `security/limits.ts` (no environment variable or request field can change them). They are product decisions to be confirmed by the owner; changing one is a one-line edit.

### 11.3 Quota under concurrency

Creation runs in a transaction that first takes `pg_advisory_xact_lock(hashtextextended(userId, 0))`, then counts the user's active monitors and inserts. Creations of the same user are serialized (other users do not wait), so the count cannot be overtaken by parallel requests: a test fires 40 parallel creations for one user and exactly 25 succeed. No schema change or migration was needed.

### 11.4 Worker

Findings: concurrency was 1 (default), so one slow monitor delayed every other user for up to its whole timeout, completed jobs were never pruned (unbounded Redis growth), and each job carried the monitor's URL, headers (including `Authorization`) and body in Redis.

Changes (no new architecture; same BullMQ queue):
- **Concurrency 4 per worker** with a **per-user cap of 2 simultaneous checks** (Redis counter with a 60 s safety TTL, valid across workers). Excess jobs of a user are *delayed* 2–2.5 s (`DelayedError`), not dropped, so a user with many slow monitors can use at most 2 of the 4 slots. Tested: 4 slow monitors of one user + 1 healthy monitor of another → the healthy one is checked in < 1.8 s and the slow ones never exceed 2 in parallel.
- Jobs now carry **only `endpointId`**; the worker reads the current configuration from the database, so no URL/header/body secret sits in Redis and an edit applies to jobs already queued. Old jobs with extra fields still work (extras ignored).
- **Stale jobs** (waiting more than max(2 × interval, 60 s) past their scheduled time) are discarded instead of replayed in a burst after a backlog.
- `removeOnComplete {100, 1 h}` and `removeOnFail {200, 24 h}` bound Redis growth; delivery attempts unchanged (2).
- The connector deadline (≤ 30 s) still bounds every check.
- **REL-05 (`removeEndpointJob` never matches) is untouched**, as instructed. It still lets obsolete repeatable jobs accumulate and an interval change keeps the old cadence alive; the stale-job and ignore-inactive guards limit the damage but do not fix it. It needs its own approved step.

### 11.5 Alerts

- DOWN / UP_AGAIN messages no longer contain the monitor URL: they show the monitor name and `protocol//host[:port]` only (no credentials, path or query, where tokens live). The text is stripped of control/invisible characters and limited in length; the monitor name cannot inject lines.
- **Discord**: the webhook must be `https://discord.com|discordapp.com|canary.discord.com|ptb.discord.com/api[/vN]/webhooks/<id>/<token>`, no credentials/port/query; anything else is refused without a connection (`WEBHOOK_NOT_ALLOWED` in logs, the value is never logged). The payload sets `allowed_mentions: { parse: [] }`, so a monitor named `@everyone` cannot ping.
- **Telegram**: fixed host `api.telegram.org`; the bot token and chat id are validated by format before building the URL.
- Both channels now go through the protected connector: DNS and IP validation, no proxies or environment variables (previously axios honoured `HTTP(S)_PROXY`; operators behind a mandatory proxy must note this), **redirects are not followed** (a 3xx counts as a failed delivery), 10 s total deadline, 64 KiB response limit.
- The message (user-influenced text) only travels in the POST body; it cannot change the destination.
- **E-mail** uses nodemailer with operator-provided SMTP settings; it never contacts a user-controlled destination and its subject is fixed. Not changed beyond sanitizing the text.
- Alert delivery failures log only channel, category, code and HTTP status (`logSafeError`).

### 11.6 DNS partial failures (review item)

A name with an answer for one family and a timeout/SERVFAIL/REFUSED for the other is now **inconclusive** and fails closed (`DNS_FAILED`) instead of proceeding with half the answer; a plain NODATA for one family is normal (IPv4-only hosts keep working). Truncated bodies with `expectedBodyContains`: the expected text is looked up in the first 1,000 characters of what was read (≤ 1 MiB); if it is missing and the body was cut, the error says so. A cut body cannot produce a false UP (the text must really be present), only a false DOWN for content far into the response.

### 11.7 Inventory of existing monitors

`security/endpointInventory.ts` classifies stored monitors with the same schema the API uses ("would this be accepted today?") and counts users over quota. `scripts/endpoint-inventory.ts` reads rows from stdin and prints only ids and violation codes (never URLs, headers or bodies). It is read-only; nothing is deleted or modified.

### 11.8 Residual risks

- Public hosts can still be probed on non-blocked ports, and timing side channels remain.
- `expectedBodyContains` only sees 1,000 characters (legacy behaviour).
- REL-05 as above; no job-level fairness beyond the per-user cap (BullMQ OSS has no groups); a user with 25 slow monitors can still delay their own checks.
- A worker killed mid-check leaves its per-user counter until the 60 s TTL expires.
- Legacy monitors that violate the policy keep failing as DOWN at runtime until their owners fix them.
- E-mail/SMTP and database/Redis traffic are outside this connector by design.


## 12. Concorrência do worker, SMTP e agendamento (01C.6)

Corrige os achados A–E da reprodução 01C.5.1. Nenhum limite de produto mudou (25 monitores, 30 s de intervalo mínimo,
2 checks simultâneos por usuário, 10 checks manuais por minuto, 8 em andamento por processo).

### 12.1 Slots por usuário com dono e lease (`workers/userSlots.ts`)
- Um ZSET por usuário (`monitorae:worker:slots:<userId>`): membro = token único da execução, score = vencimento do lease
  (relógio do Redis). Scripts Lua atômicos:
  - **acquire**: remove leases vencidos, recusa se já há 2 válidos, senão grava o token. Uma tentativa **recusada não escreve
    nada** (antes cada tentativa renovava o TTL da chave inteira, então um slot abandonado nunca expirava — achado A).
  - **renew**: só renova se o token existe e não venceu; senão devolve 0 ("lease perdido").
  - **release**: remove só o token da execução. Um job antigo nunca libera o slot de outro (achado B).
- Lease de 30 s, renovado a cada 10 s enquanto o check realmente roda; teto absoluto de posse de 180 s.
- **TTL não é exclusão mútua.** Se o lease se perde (renovação rejeitada, Redis inalcançável até o prazo local vencer ou teto
  de posse), a operação recebe `AbortSignal` e é **abortada** (conexão encerrada, nada gravado como DOWN, sem alertas). O prazo
  local é contado a partir do ENVIO da última renovação, então o aborto acontece antes de o Redis poder conceder o slot a
  outra execução.
- Estados: *ativo* (token no ZSET, score no futuro), *expirado* (score no passado: ignorado e removido no próximo acquire),
  *de execução antiga* (token que não é mais o dono: release/renew devolvem 0 e não alteram nada).
- Redis fora do ar: `acquire` falha (falha fechada; o BullMQ repete o job). Release que falha não vaza: o lease vence em ≤ 30 s.
- Worker que morre: o slot some em ≤ 30 s (medido: 29,8 s a 30,1 s). Antes: indefinidamente.

### 12.2 SMTP
O nodemailer esperava até 2 min (conexão) e 10 min (socket). Agora: conexão 5 s, saudação 5 s, socket 8 s, DNS 5 s e prazo
total de entrega de 15 s (`withDeadline`). Medido com servidor falso: sem saudação 5,5 s; saudação e silêncio 8,0 s; a
conexão é encerrada pelo cliente. Falha de entrega não impede o `HealthCheck` (já gravado antes dos alertas). **Só timeouts
reduzem o bloqueio de minutos para segundos, mas não o eliminam**: um SMTP lento continua ocupando um slot por até ~8–15 s por
alerta. Se isso for um problema real, a solução é uma fila própria de entrega de alertas (mudança de arquitetura, proposta
separada; não implementada).

### 12.3 Agendamento (corrige REL-05)
Tipos de job na fila `health-checks`:
- **agendamento (Job Scheduler)**: a "receita"; um por monitor, id `health-check-<endpointId>`, em `bull:health-checks:repeat`;
- **atrasado (delayed)**: a próxima execução já criada, esperando o horário;
- **em espera/ativo**: pronto para um worker / em execução;
- **histórico**: concluídos e falhos, podados por tempo e quantidade.

Regras: `upsertJobScheduler` é atômico e idempotente (dois processos agendando o mesmo monitor deixam um agendamento);
alterar o intervalo **substitui** o agendamento e só **adia** a próxima execução (`startDate = agora + intervalo`; sem isso o
BullMQ executa um check imediato a cada upsert, o que permitia gerar checks acima da frequência contratada); editar nome/URL
não reescreve nada; excluir remove o agendamento; um job de agendamento órfão (monitor inativo) se remove ao ser executado.
O worker só executa jobs de agendamento do agendamento ATUAL e do intervalo vigente (`jobOrigin`): jobs de repeatables
legados e de intervalos já substituídos são ignorados. Medido: 5 edições + 24 criações/exclusões + 1 monitor de 30 s → exatamente
2 checks em 65 s (antes: 14 em 75 s e 144 execuções de jobs mortos).

### 12.4 Migração dos repeatables legados
Repeatables antigos (chave = hash, `name = check`) ficam **inertes** (o worker os ignora) e **não são apagados no boot**.
A remoção é explícita:
```
npx tsx scripts/reconcile-schedules.ts                          # plano, somente leitura
npx tsx scripts/reconcile-schedules.ts --apply                  # cria/corrige agendamentos (aditivo)
npx tsx scripts/reconcile-schedules.ts --apply --remove-legacy  # remove só os legados de health check
```
O boot (`scheduleHealthChecks`) é aditivo: cria os agendamentos que faltam, corrige intervalos e remove agendamentos de
monitores inativos; nunca remove legados nem outros tipos de job, nem histórico. Plano recomendado: dry-run, `--apply`,
conferir, `--apply --remove-legacy`. Simulado em Redis descartável nos testes (`tests/scheduler.integration.test.ts`).

### 12.5 Checks manuais
A capacidade (8 por processo) é reservada antes de qualquer `await` e devolvida uma vez no `finally`. 20 e 40 requisições
simultâneas: pico 8, restante 429 com `Retry-After`; o limite de 10/min por usuário (Redis) segue valendo.

### 12.6 Riscos residuais
Alertas inline no job (SMTP lento ainda custa segundos de slot); F (falha da fila após o commit) e G (falha de alerta após
atualizar o status) seguem abertos, por decisão; alertas continuam globais do operador; a limpeza dos legados em Redis de
desenvolvimento depende da execução manual do script.

## 13. Consistência: agendamento após o commit e transição de status (01C.7)

Corrige os achados F e G. **Sem schema novo, sem migration e sem dependências.**

### 13.1 Achado F — agendar depois de salvar
Causa: o monitor é gravado no Postgres e só então agendado no Redis; não há transação comum, e uma falha do Redis virava
HTTP 500 com o monitor já salvo (e o cliente repetia o POST).
Agora: POST, PUT e DELETE respondem com a verdade (201/200 — o dado foi salvo) e, se o agendamento falhar, acrescentam
`meta.scheduling = "pending"`; o erro é registrado sem dados sensíveis. A cota continua contando o monitor salvo.
A recuperação é a reconciliação idempotente do 01C.6, agora também **periódica** (`startScheduleReconciler`, a cada 60 s,
sem sobreposição, tolerante a rodadas que falham) além do boot. Ela cria agendamentos que faltam, corrige intervalos e remove
agendamentos de monitores inativos; reexecutar nunca duplica. Um monitor apagado durante a reconciliação não recebe
agendamento (a aplicação relê os monitores ativos) e, se receber, o job órfão se remove.
Alternativas descartadas: compensar apagando o monitor (a própria compensação pode falhar; o cliente veria "erro" e o
dado sumiria); outbox de agendamento (exigiria tabela nova, ver 13.4).

### 13.2 Achado G — status, incidente e alerta
Causa: o status era gravado antes do incidente e do alerta, em passos separados e com a entrega no meio; falhar depois do
`update` perdia a transição (o check seguinte via DOWN→DOWN), e checks concorrentes liam o mesmo status anterior e
duplicavam incidente e alerta.
Agora, em três passos independentes:
1. o `HealthCheck` é gravado sozinho (um resultado válido nunca é desfeito por falha de incidente/alerta/entrega);
2. **uma transação** com `SELECT … FOR UPDATE` na linha do monitor grava o novo status, o incidente (no máximo um aberto;
   `UP_AGAIN` resolve todos os abertos) e as **intenções de alerta** (linhas `Alert` com `sent=false`). Ou tudo, ou nada: se
   falhar, o status não muda e a transição é detectada de novo no retry/próximo check. O lock serializa checks concorrentes
   do mesmo monitor (sem ele, 8 checks geravam 7 alertas — verificado por mutação);
3. depois do commit, a entrega externa (Discord/Telegram/SMTP), fora de qualquer transação. Falha de entrega só deixa
   `sent=false`; falhar ao marcar `sent=true` é só registrado. O aviso em tempo real (Redis pub/sub) é melhor esforço.
Diferença entre os dois tipos de falha: **persistir** a intenção falha o check inteiro de forma recuperável (retry);
**entregar** falha sem afetar nada e sem retry automático.

### 13.3 Garantias e limites
- Estado do monitor, incidente e intenção de alerta são atômicos; nenhum incidente é perdido por falha de gravação.
- Sem incidentes/alertas duplicados por retry ou concorrência (um incidente aberto por monitor; transição vista uma vez).
- Crash depois do commit e antes da entrega: tudo está gravado e o alerta fica `sent=false` (a entrega é *no máximo uma vez*;
  não há reenvio automático).

### 13.4 Propostas que exigem aprovação (NÃO implementadas)
- Contador de tentativas e varredura de reenvio de alertas (`Alert.attempts`, `Alert.nextAttemptAt`), para entrega *pelo
  menos uma vez* após crash ou falha transitória do canal.
- Índice único parcial `Incident(endpointId) WHERE resolvedAt IS NULL`, para garantir no banco o que hoje o lock garante na
  aplicação.
- Outbox de agendamento (tabela de intenções de schedule) se a reconciliação periódica de 60 s não bastar.
Todas exigem migration do Prisma.

## 14. Ajustes finais de regressão (01C.9)

### 14.1 Exclusão × reconciliação (corrida confirmada na 01C.8)
- **Problema:** `reconcileSchedules` lia os monitores ativos e só depois fazia o upsert de cada agendamento. Uma exclusão
  (soft delete: `isActive = false`, seguida de `removeJobScheduler`) que caísse entre a leitura e o upsert tinha o
  agendamento recriado pelo upsert tardio. O efeito era limitado (o reconciliador periódico removia o órfão em até 60 s e
  o worker descarta o job de monitor inativo), mas existia.
- **Correção mínima:** `upsertSchedulerIfActive` (`workers/scheduler.ts`) faz o upsert, **relê** o monitor e, se estiver
  inativo, remove o agendamento *daquele* monitor (e o próximo job que ele gerou). Vale para a reconciliação e para
  `addEndpointJob` (POST/PUT). Sem lock distribuído, sem tocar nos demais monitores, jobs ou históricos.
- **Por que fecha a corrida:** a exclusão faz (D1) gravar `isActive = false` e (D2) remover o agendamento; o upsert é (U) e a
  releitura (R), com U antes de R. Se R ainda vê o monitor ativo, D1 vem depois de R, portanto D2 vem depois de U e remove
  o agendamento. Se R o vê inativo, a remoção compensatória age. Idempotente: repetir não duplica nem recria.
- **Janela residual (inevitável entre PostgreSQL e Redis, que não compartilham transação):** só existe se D2 falhar (Redis
  indisponível durante a exclusão). Nesse caso o agendamento órfão permanece até o próximo ciclo do reconciliador (<= 60 s)
  ou até o job disparar e o worker o descartar. Nenhum check roda em monitor inativo. É o comportamento já documentado em
  13.1 e coberto pelo teste "DELETE when removing the schedule fails".
- **Testes:** `consistency.integration` 5b (reconciliação), 5c (`addEndpointJob`) e 5d (outro ordenamento); 5b/5c falham sem
  a releitura (verificado por mutação).
- **Efeito colateral intencional:** `addEndpointJob` agora recusa agendar um monitor inexistente ou inativo. Dois testes que
  dependiam do contrário foram ajustados, mantendo a intenção: `scheduler.integration` 13 cria o agendamento órfão direto
  na fila (simulando uma exclusão que não alcançou o Redis) e `infra.integration` grava o monitor no Postgres descartável
  antes de agendá-lo.

### 14.2 Mensagem de agendamento pendente (frontend)
`frontend/src/lib/endpointMessages.ts` decide a mensagem: normal ("Endpoint created and scheduled.") ou, com
`meta.scheduling = "pending"`, que o monitor foi salvo e o sistema tentará agendar automaticamente. Não repete o POST, não
apaga o monitor e não mostra falha. O contrato da API não mudou. Teste: `tests/frontend.endpointMessages.test.ts`.

### 14.3 Estabilidade dos testes
- Os testes que liam um efeito colateral logo após o primeiro sinal observável agora esperam a condição final, com prazo
  explícito: liberação do slot (`worker.integration`) e `currentStatus` depois do `HealthCheck` (`checker.integration`;
  desde a 01C.7 o status é gravado numa segunda transação).
- O teste de navegador `auth-races.browser.test.ts` não usa mais as portas fixas 3101/3102: reserva portas livres no
  `before`. Duas execuções da suíte ao mesmo tempo não colidem por porta.

## 15. SKY-01: headers do usuário em redirects entre origens (01C.10)

### 15.1 Problema (achado da revisão independente do PR #4)
Ao mudar de origem num redirect, o conector removia apenas headers cujo **nome** casava com uma lista (`authorization`,
`cookie`, `proxy-authorization` ou `token|secret|api-key|auth|session|credential|password|signature`). Qualquer header
personalizado com outro nome (por exemplo `x-customer-key`, `x-hmac`, `x-trace-id`) seguia para o servidor de destino do
redirect, que pode ser de terceiros. Os valores de `Accept` e `User-Agent` escolhidos pelo usuário também seguiam.

**Reprodução (antes da correção)**, com dois servidores locais descartáveis e sentinelas fictícios, redirect 302 para outro
hostname e para outra porta: chegaram ao segundo servidor `x-customer-key`, `x-hmac`, `x-trace-id`, `accept` e `user-agent`
do usuário; só `authorization`, `cookie` e `x-custom-secret` tinham sido removidos.

### 15.2 Política atual
- **Origem** = protocolo + hostname + porta (`isSameOrigin`; porta padrão explícita ou implícita é a mesma).
- **Mesma origem**: todos os headers do usuário são preservados.
- **Origem diferente**: NENHUM header fornecido pelo usuário segue. O conector recomeça dos seus próprios headers:
  `User-Agent: Monitorae-HealthCheck/1.0`, `Accept: */*` e `Accept-Encoding` (necessário para decodificar a resposta);
  `Host`, `Connection` e (só com corpo) `Content-Length` são montados por salto. Nada vem da configuração do monitor.
- Não há lista de nomes: um segredo com qualquer nome não atravessa.
- A troca é permanente na cadeia: `headers` é reatribuído, então voltar depois à origem inicial **não restaura** o que foi
  removido, e saltos seguintes dentro da nova origem também seguem sem headers do usuário.
- Inalterado: downgrade HTTPS→HTTP recusado; 301/302+POST e 303 viram GET sem corpo; 307/308 mantêm método e corpo só na
  mesma origem (outra origem: `REDIRECT_BODY_BLOCKED`); cada salto passa pela validação SSRF completa; limite de 3 redirects.

### 15.3 Efeito para quem monitora
Um monitor cuja API depende de um header personalizado **depois de um redirect para outra origem** deixa de enviá-lo (era
o vazamento). O `Accept` padrão do checker (`application/json, text/plain, */*`) vira `*/*` nesse salto. Quem precisa do
header deve apontar o monitor para a URL final. Isso é intencional.

### 15.4 Testes
`outboundHttp.test.ts`, bloco "redirect header policy (SKY-01)" (Authorization, Cookie, header com segredo, nomes
inocentes, Accept/User-Agent, mesma origem, porta, hostname, protocolo, cadeia, retorno à origem inicial, destino privado,
métodos e corpos, ausência de segredos em logs e erros) e o teste 9 reescrito. Contra o código antigo, 8 deles falham.

## 16. Ordenação dos checks e concorrência de agendamentos (01C.11, SKY-03 e SKY-04)

### 16.1 SKY-03 — um resultado antigo ou inválido não sobrescreve um estado mais novo
**Problema.** O estado do monitor era decidido por quem CONFIRMAVA por último a transação, não pela observação mais nova:
um check lento (DOWN) que começou antes e terminou depois de um check rápido (UP) revertia o monitor para DOWN, com
incidente e alerta espúrios; uma execução cujo lease já se perdera (sinal abortado enquanto a transação esperava o
`FOR UPDATE`) também persistia status, incidente e alerta.

**Regra (dentro da transação protegida por `FOR UPDATE`, em `healthCheckRunner.ts`).**
- *Instante da observação* = `clock_timestamp()` do **PostgreSQL**, lido imediatamente ANTES de o check começar. É a mesma
  fonte de tempo para API e workers (sem desvio de relógio entre máquinas); a ordem entre checks é a ordem de INÍCIO.
- *Guarda monotônica*: com o lock da linha, a observação só altera o monitor se `observedAt > Endpoint.lastCheckedAt`.
  `lastCheckedAt` passa a ser o instante da última observação APLICADA, e só avança por observações aceitas: um resultado
  obsoleto nunca o adianta.
- *Empate* (mesmo milissegundo, a resolução da coluna): conta como obsoleta. O primeiro a confirmar vence; o segundo é
  descartado, sem flip-flop.
- *Resultado descartado por obsolescência*: continua no histórico (`HealthCheck`, com `checkedAt` = instante da
  observação, então o histórico fica ordenado pela observação e não pela ordem de gravação), mas não altera status,
  incidente, alerta nem `lastCheckedAt`. O retorno traz `stale: true` e o status vigente (a rota manual continua
  respondendo 201 com a observação feita).
- *Abort*: depois de adquirir o lock, e antes de qualquer alteração, o runner reverifica `signal.aborted`. Abortado =
  `CheckDiscardedError`, a transação inteira é desfeita e o `HealthCheck` já gravado é removido (resultado não confiável).

**Janela residual (documentada, não eliminável sem fencing do lease).** O lease do slot vive no Redis e o commit no
Postgres: não existe operação atômica entre os dois. Um abort que chegue DEPOIS da reverificação e antes do commit (ou
durante a entrega) não desfaz uma transação que já é consistente (status + incidente + intenção de alerta completos, alerta
pendente, entrega pulada). Por isso a guarda monotônica é a defesa principal: mesmo nessa janela, um resultado só se aplica
se for mais novo que o estado vigente.

**Limites da ordenação por tempo.** (a) Um salto do relógio do PostgreSQL para trás (ajuste de NTP) faz checks legítimos
parecerem antigos até o relógio alcançar `lastCheckedAt`; (b) resolução de milissegundo (empates resolvidos como acima).
Se for necessário um critério estrito, a alternativa é um *fencing persistente* (contador por monitor no Postgres,
incrementado ao iniciar o check): exige migration e aprovação, e não foi implementada.

### 16.2 SKY-04 — a reconciliação BullMQ não remove nem sobrescreve agendamentos válidos
- **R1 (remoção a partir de snapshot velho).** Os agendamentos agora são lidos ANTES dos monitores: um agendamento só
  existe depois de o monitor existir no banco, então nenhum monitor com agendamento no snapshot fica fora da leitura de
  monitores. Além disso, na hora de remover, o monitor é RELIDO: ativo → o agendamento é mantido (e corrigido, se o
  intervalo divergir); inativo/inexistente → removido. Não há reativação de monitor (só a criação define `isActive = true`),
  então a decisão de remover não pode ser invalidada depois da releitura.
- **R2 (sobrescrita do intervalo).** `upsertSchedulerIfActive` agora faz upsert, relê o monitor e repete o upsert enquanto o
  intervalo do banco for diferente do gravado (no máximo 5 vezes; depois, a reconciliação periódica fecha a diferença).
  Prova: seja `v` o valor gravado e R a releitura. Se R vê `w ≠ v`, repete com `w`. Se R vê `v`, qualquer edição posterior
  grava o banco DEPOIS de R e faz o upsert DEPOIS disso, portanto vence. Nenhuma sincronização por tempo.
- Reescritas desnecessárias continuam evitadas (um upsert adia a próxima execução): só se reescreve quando o agendamento
  falta ou diverge.

### 16.3 Testes
`sky03-04.integration.test.ts` (SKY-03: A DOWN antes / B UP depois, o espelho, manual × agendado, empate, fronteira
da regra, lease perdido esperando o lock, abort durante a persistência, abort na entrega, falha de persistência, timeout,
compatibilidade com histórico e alertas legítimos; SKY-04: POST, PUT, DELETE
concorrentes com a reconciliação, plano velho, duas reconciliações, falhas do Redis, recuperação, ausência de duplicatas,
preservação dos outros monitores), com barreiras determinísticas. Contra o código anterior: 7 e 5 testes falham.

### 16.4 Auditoria complementar (01C.11.1)
**R2 — consistência imediata × convergência eventual.** O que é garantido: *convergência*. Quando todas as operações em
andamento terminam, o Redis iguala o PostgreSQL. Prova: o último upsert a ser APLICADO no Redis pertence a um ator Z que
relê o banco DEPOIS de aplicá-lo; a última gravação do intervalo no banco aconteceu antes de o upsert correspondente ser
aplicado, logo antes da releitura de Z, que vê o valor final e, se for diferente do seu, repete o upsert. O que NÃO é
garantido: *consistência imediata*. Um upsert antigo aplicado por outro ator fica visível no Redis até o dono dele reler o
banco (janela de milissegundos, teste 17), e se o dono morrer entre o upsert e a releitura (processo encerrado, resposta
perdida) a divergência dura até a próxima reconciliação periódica (60 s, teste 18). Foi verificado de forma exaustiva que
nenhuma ordem de aplicação de três upserts concorrentes (reconciliador com intervalo velho e duas edições da API) deixa
divergência permanente (teste 16, as 6 permutações). Nenhuma mudança de código foi necessária, e um lock distribuído não
se justifica: ele só trocaria a janela de milissegundos por outra (a expiração do próprio lock) sem eliminar o caso do
dono que morre.

**SKY-03 — limitações reais do timestamp em milissegundos.**
- `lastCheckedAt` é `timestamp(3)` e o Prisma entrega `Date` (ms): o `clock_timestamp()` do Postgres (µs) é truncado. Duas
  observações no MESMO milissegundo são indistinguíveis; a regra trata o empate como obsoleto, então a segunda a confirmar
  é descartada mesmo que tenha começado alguns microssegundos depois. O efeito é perder UMA observação simultânea (ela
  continua no histórico), nunca produzir um estado ou alerta incoerente.
- O tempo medido é de INÍCIO da observação. Um check muito lento que começou antes de outro mais rápido é considerado mais
  antigo, mesmo tendo terminado por último: é a regra pretendida (o "mais novo" é o que começou depois).
- O relógio do Postgres não é monotônico (ajuste de NTP, salto para trás): checks legítimos podem parecer obsoletos até o
  relógio alcançar `lastCheckedAt`. Para uma garantia estrita, a alternativa é fencing persistente (contador por monitor),
  que exige migration e aprovação.
- Os testes não dependem de temporização: a ordem entre observações é imposta por barreiras e `waitClockPast` espera o
  relógio do banco passar para o milissegundo seguinte; empates são produzidos com o relógio simulado.

### 16.5 Isolamento dos testes de integração (01C.11.1)
Incidente da 01C.11: um import estático de `src/lib/prisma` antes de `startTestApp()` ligou o `PrismaClient` ao banco de
desenvolvimento (o Prisma lê o `.env` sozinho) e os testes gravaram lá. Proteção em camadas, todas antes da primeira
consulta (`tests/helpers/isolation.ts`):
1. `npm test` carrega `tests/helpers/isolationPreload.ts` (`--import`), que troca `DATABASE_URL` por um valor BLOQUEADO
   (porta 1) antes de qualquer módulo, e `REDIS_URL` também, mas só quando ela existe no ambiente: um cliente criado cedo
   não alcança nada. (Definir `REDIS_URL` sempre fazia módulos que hoje falham cedo criarem clientes que reconectam sem
   parar e deixava a suíte mais lenta o bastante para derrubar o teste de navegador, sensível a temporização.)
2. `startTestApp()` recusa começar se já existe um PrismaClient (`globalThis.prisma`), antes de subir infraestrutura.
3. `assertDisposableDatabase/Redis`: só loopback, banco `monitorae_test_*` e portas efêmeras (>= 1024) fora das de
   desenvolvimento (5432, 5433, 6379, 6380).
Testes negativos (`testIsolation.test.ts`) com configuração de desenvolvimento SIMULADA, sem Docker e sem consultas.
Limite: rodar `npx tsx --test` direto, sem o preload, perde a camada 1 (as camadas 2 e 3 continuam); use `npm test`.
