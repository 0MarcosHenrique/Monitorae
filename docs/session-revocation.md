# Global session revocation (incident procedure)

Use when credentials, the Redis dump or the session store may be compromised, or after a suspected
session-theft incident. **Every user is signed out and must log in again.** User accounts, endpoints and
history are not touched. Redis data other than sessions (BullMQ queues, schedules) is not touched.

## What is removed
Only keys matching `monitorae:session:*` (the SHA-256 of each session id; see `docs/authentication.md`).
The short-lived replacement markers `monitorae:session-replaced:*` (<= 120 s, hash only, cannot authenticate anyone) are deliberately NOT matched by this pattern and expire by themselves.
**Never use `FLUSHALL` or `FLUSHDB`**: they would also delete the BullMQ queues/repeatable jobs in the same Redis database.
Avoid `KEYS` on a busy Redis; `--scan` iterates incrementally.

## Procedure (local / Docker Compose)
Run from the repository root. The Redis password stays inside the container (read from its own environment, never typed
on a command line or logged).

1. **Dry run - count only:**
   ```bash
   docker compose exec -T redis sh -c 'export REDISCLI_AUTH="$REDIS_PASSWORD"; redis-cli --scan --pattern "monitorae:session:*" | wc -l'
   ```
2. **Revoke** (`UNLINK` frees memory asynchronously; batches of 100 keys):
   ```bash
   docker compose exec -T redis sh -c 'export REDISCLI_AUTH="$REDIS_PASSWORD"; redis-cli --scan --pattern "monitorae:session:*" | xargs -r -n 100 redis-cli UNLINK'
   ```
3. **Verify** - repeat step 1: it must print `0`. Any request made with an old cookie now answers `401`.
4. If the incident involved `AUTH_TOKEN_SECRET`, rotate it too (see `docs/credential-rotation.md`) and restart the backend.
   Rotating the secret alone does **not** revoke sessions: sessions are validated against Redis, not signed.
5. Sessions created while the procedure runs are valid. For a hard cut-over, stop the backend first
   (`docker compose stop backend`), run steps 1-3, then start it.

## Other environments
Use the same `--scan --pattern "monitorae:session:*"` + `UNLINK` against the managed Redis with its own credentials
(`REDISCLI_AUTH` or TLS options); keep the password out of shell history. If several apps share the Redis database,
the `monitorae:session:` prefix is what limits the blast radius - do not widen the pattern.

## Revoking one user
Sessions are stored by hash of the id, so they cannot be searched by user without reading every record
(`GET` on each key and matching `userId`). That is a known limitation (no per-user index); for a single compromised
account prefer the global procedure.

## Verification performed (01B.1)
The commands were validated against a disposable Redis holding 250 session keys plus a BullMQ-like key and two
unrelated keys: all 250 session keys were removed and the other 3 keys remained. They were **not** run on the
development Redis.
