# SSRF — Destination policy (Security 01C.1)

Status: **policy module implemented, not yet wired in.** `backend/src/security/destinationPolicy.ts` is a pure module (no I/O, no DNS, no dependencies). Nothing imports it yet, so production behaviour is unchanged. Wiring happens in later steps (see the roadmap at the end).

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

## 5. Design (not implemented): protected connector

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

1. **01C.1 (this step)** — policy module, vectors, docs.
2. 01C.2 — protected connector (design in §5), swap into `runHealthCheck`, tests with local fake servers and a fake resolver.
3. 01C.3 — API validation with the policy, quotas and limits (URL length, interval, timeout), restrict method/headers/body.
4. 01C.4 — worker hardening: concurrency, deadlines, generic errors, URL redaction in alerts, response-body policy.
5. 01C.5 — read-only report of existing rows that violate the policy, migration plan, end-to-end tests.

## 8. Tests

`backend/tests/destinationPolicy.test.ts` — 289 deterministic test cases: 182 URL vectors, 90 address vectors, DNS-answer and remote-address checks, idempotence of normalisation, no-echo of input in messages, and the "syntactically valid ≠ allowed" assertions.
