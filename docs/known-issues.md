# Known issues (registered, not fixed)

Items found during the security foundation work (Prompt 01A / 01A.1). They are **out of scope** for that
work and are tracked here so they are not lost.

## REL-05: Obsolete scheduled jobs in BullMQ

- **Status: FIXED in Security 01C.6** (see `docs/ssrf-destination-policy.md`, section 12). Kept below as history.
- **Severity (at the time):** medium (reliability), later escalated: it let a user exceed the contracted check frequency.
- **Original status:** confirmed, not fixed.
- **Where:** `backend/src/workers/scheduler.ts`, `removeEndpointJob()`.
- **Evidence:** the function looks the job up with `repeatableJobs.find((job) => job.id === jobId)`, but
  `Queue.getRepeatableJobs()` in the installed BullMQ (5.78.0) returns objects with `key`, `name`, `every`,
  `next`, `endDate`, `tz` and `pattern`, **without `id`**. The lookup therefore never matches and nothing is removed.
- **Impact:**
  - Deleting a monitor does not remove its repeatable job. It keeps firing; the runner ignores inactive
    endpoints, so there is no user-visible effect, but the queue accumulates dead jobs.
  - Changing a monitor's interval creates a second repeatable job (different key) while the old one keeps running,
    so the endpoint is checked at both cadences.
  - `addEndpointJob()` calls `removeEndpointJob()` first, so every update hits the same problem.
- **Test:** `backend/tests/infra.integration.test.ts`, test "removeEndpointJob removes the repeatable job"
  (marked `todo`). It starts passing once fixed; keep it.
- **Suggested direction (for a later prompt):** match on the repeatable `key` (or derive it) instead of `id`,
  or use `Queue.removeJobScheduler`/job schedulers, and add a boot-time reconciliation that removes jobs for
  endpoints that are inactive or no longer exist. Depends on the worker/scheduler refactor planned later.

## OPS-02: `start` script points to a path that does not exist

- **Severity:** low. **Status:** confirmed, not fixed.
- **Where:** `backend/package.json`, `"start": "node dist/server.js"`.
- **Evidence:** `tsconfig.json` includes both `src/**/*` and `prisma/seed.ts`, so `tsc` infers the repository
  root and emits `dist/src/server.js` (and `dist/prisma/...`). `dist/server.js` is never produced.
- **Impact:** `npm start` fails after `npm run build`. Development (`npm run dev`, Docker) is unaffected.
- **Note:** the fix touches the build layout (`rootDir`/`include` or the script) and the production Dockerfile,
  so it belongs with the production-build work.

## OPS-03: `npm test` glob is not portable to the Node version used in Docker

- **Severity:** low. **Status:** confirmed, not fixed.
- **Where:** `backend/package.json`, `"test": "tsx --test tests/**/*.test.ts"`.
- **Evidence:** the pattern is unquoted. Where the shell does not expand it (Windows `cmd`), `tsx --test` relies on the
  Node test runner expanding globs, which exists only from Node 21. The Docker image uses `node:20-alpine`
  (and the README says Node 20+), so `npm test` is not reliable there. It works on the Node 24 used locally.
- **Impact:** tests may not be discovered inside the Docker image or on Node 20.
- **Suggested direction:** list the test files explicitly, or add a small runner script that globs with a
  portable library; verify on Node 20 as part of the CI work.
