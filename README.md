# Monitorae - Real-time API Monitor

Monitorae is a full-stack monitoring project for tracking API health, latency, status changes, alerts and incidents.

The goal is to provide a practical dashboard where users can register endpoints, run scheduled health checks and inspect the latest availability history.

## Features

- Register API endpoints with method, timeout, interval and expected status codes.
- Run scheduled checks with Redis and BullMQ.
- Store health check history in PostgreSQL with Prisma.
- Detect status changes and create alerts/incidents.
- Provide a Next.js dashboard for endpoint status overview.
- Run manual checks from the dashboard.
- Edit endpoint configuration from the dashboard.
- Inspect endpoint details with latency history, alerts and incidents.
- Send configurable alerts through Discord, Telegram or SMTP email.
- Register/login users with server-side sessions (opaque id in an HttpOnly cookie, stored hashed in Redis).
- Use the dashboard account panel to login/register/logout; every request is session-authenticated and CSRF-protected.
- Docker Compose setup for local development.

## Tech Stack

### Frontend

- Next.js 16
- React 19
- TypeScript
- CSS

### Backend

- Node.js 20
- Fastify
- PostgreSQL
- Prisma ORM
- Redis
- BullMQ
- TypeScript

## Getting Started

### Requirements

- Docker and Docker Compose
- Node.js 20, if running services outside Docker

See [REQUIREMENTS.md](./REQUIREMENTS.md) for local ports, environment variables and verification commands.

### Configure Secrets (required)

The backend refuses to start without a valid configuration, and Docker Compose will not start without
credentials. Create your local `.env` from the example and replace every placeholder with random values:

```bash
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # run once per secret
```

- `AUTH_TOKEN_SECRET`: 32+ random bytes (64 hex characters). Defaults and placeholders are rejected.
  It also derives the CSRF/cookie-signing keys. **Changing it invalidates CSRF tokens; to revoke sessions flush the `monitorae:session:*` keys.**
- `AUTH_TOKEN_TTL_SECONDS`: absolute session lifetime in seconds (default 7 days). Sessions are never renewed by use.
- `POSTGRES_USER` / `POSTGRES_PASSWORD` / `REDIS_PASSWORD`: Redis authentication is mandatory.
- `CORS_ORIGINS`: explicit list of allowed frontend origins (no wildcard). Defaults to `http://localhost:3000`
  in development; **required** when `NODE_ENV=production` (use your real `https://` origin; `http://` is rejected in production
  because session cookies are `Secure`).
- `PORT`: optional backend port (1-65535, default 3001).

Network exposure: Redis is not published to the host. PostgreSQL is published only on `127.0.0.1`
(for host tooling such as `prisma migrate`); remove that mapping if you do not need it.

Port conflict: if something on your machine already listens on 5432 (for example a PostgreSQL installed as
a Windows service), Docker fails with a "ports are not available" error. Set `POSTGRES_HOST_PORT=5433` (or any
free port) in `.env` and use that port in `DATABASE_URL` for host tooling (`127.0.0.1:5433`).

Already have a local PostgreSQL volume created with older credentials? Changing `POSTGRES_PASSWORD` does
**not** change an existing database. See [docs/credential-rotation.md](./docs/credential-rotation.md).

### Run With Docker

```bash
docker compose up -d
```

The backend container runs Prisma generate and applies pending migrations before starting the API.

Then open:

- Frontend: http://localhost:3000
- Backend API: http://localhost:3001
- Backend health: http://localhost:3001/health

### Useful Backend Commands

```bash
cd backend
npm install
npm run prisma:generate
npm run prisma:migrate
npm run prisma:seed
npm run dev
```

### Safe Seed (destructive)

`npm run prisma:seed` **deletes all data** before inserting demo data. It refuses to run unless all of
these are set explicitly on the command line (never in `.env`):

```bash
APP_ENV=development \
SEED_CONFIRM_DESTRUCTIVE=delete-all-data \
SEED_TARGET_DATABASE=<exact database name from DATABASE_URL> \
DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:5432/<database> \
npm run prisma:seed
```

It is blocked when `NODE_ENV=production`, when `APP_ENV` is not `development`/`test`, when the database
host is not local (`localhost`, `127.0.0.1`, `::1`, `postgres`), or when the database name is not confirmed.
Prisma also reads `backend/.env`: make sure `DATABASE_URL` points where you intend before running it.

### Useful Frontend Commands

```bash
cd frontend
npm install
npm run typecheck
npm run dev
```

## API Routes

Auth base URL: `http://localhost:3001/api/auth`

- `GET /csrf` - issue a CSRF token (returned in the body; its secret is kept in an HttpOnly cookie)
- `POST /register` - create a user and open a session (sets the HttpOnly session cookie)
- `POST /login` - authenticate and open a new session
- `POST /logout` - revoke the session on the server and clear the cookie (idempotent)
- `GET /me` - return the current user from the session cookie

Every `POST`/`PUT`/`PATCH`/`DELETE` under `/api` (including login, register and logout) must send the
`X-CSRF-Token` header and, when the browser sends `Origin`, that origin must be in `CORS_ORIGINS`.
See [docs/authentication.md](docs/authentication.md).

Concurrent logins from the same browser cookie: one wins, the other answers `409 Session replacement conflict` (no cookie) - retry.

Base URL: `http://localhost:3001/api/endpoints`

Every request under `/api/endpoints` must send the `X-Auth-Context` header (the `contextId` returned by `register`, `login` and
`GET /me`): no/invalid session -> `401`, valid session without the header -> `428`, header of another session -> `409`.
It never replaces the cookie, the CSRF token or ownership checks. `login`, `register`, `csrf` and `me` do not need it.

- `GET /` - list active endpoints
- `GET /:id` - get one endpoint with recent checks
- `POST /` - create an endpoint owned by the authenticated user (a `userId` in the body is ignored) and schedule checks.
- `POST /:id/check` - run an immediate health check
- `PUT /:id` - update an endpoint and reschedule checks
- `DELETE /:id` - soft-delete an endpoint and remove its scheduled job

Health check:

- `GET /health` - check whether the backend process is running

## Dashboard Flow

Open `http://localhost:3000`, add an endpoint from the form and wait for scheduled checks to update the status table.

The dashboard currently shows:

- total monitored endpoints;
- current UP/DOWN/PENDING count;
- average latency from the latest checks;
- endpoint list with status, last status code, latency, interval and last check time;
- endpoint editing for URL, method, interval, timeout, expected status and expected response text;
- endpoint removal from the dashboard;
- manual check execution;
- endpoint detail pages with latency history, recent checks, alerts and incidents.
- account panel for login/register using the auth API.

## Project Status

This is an MVP intended for portfolio development. It already includes the core monitoring flow, auth, manual checks, endpoint details, configurable alerts and endpoint editing. Good next steps are UI polish, richer charts and real-time updates.
