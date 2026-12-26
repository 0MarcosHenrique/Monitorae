# Requirements

## Required For Docker

- Docker Desktop
- Docker Compose

This is the recommended way to run the project locally because it starts PostgreSQL, Redis, backend and frontend together.

## Required For Local Development

- Node.js 20 or newer
- npm
- PostgreSQL 16
- Redis 7

## Default Local Ports

- Frontend: `http://localhost:3000`
- Backend API: `http://localhost:3001`
- Backend health check: `http://localhost:3001/health`
- PostgreSQL: `127.0.0.1:5432` (loopback only; used by host tooling such as `prisma migrate`)
- Redis: not published to the host (reachable only inside the Docker network)

## Environment Variables

Copy `.env.example` to `.env` (git-ignored) and fill in every `<...>` placeholder with random values.
Generate each secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Backend (names only; see `.env.example` for descriptions):

```env
DATABASE_URL=
REDIS_URL=                # must include the Redis password: redis://:<password>@host:6379
AUTH_TOKEN_SECRET=        # required, 32+ random bytes (hex or base64); the server refuses to start otherwise
AUTH_TOKEN_TTL_SECONDS=   # optional, 60..2592000 (default 604800); absolute session lifetime
PORT=                     # optional, 1..65535 (default 3001)
CORS_ORIGINS=             # comma-separated origins; required when NODE_ENV=production
ALERT_CHANNELS=
DISCORD_WEBHOOK_URL=
TELEGRAM_BOT_TOKEN=
TELEGRAM_CHAT_ID=
SMTP_HOST=
SMTP_PORT=
SMTP_USER=
SMTP_PASS=
ALERT_EMAIL_FROM=
ALERT_EMAIL_TO=
```

Docker Compose additionally requires `POSTGRES_USER`, `POSTGRES_PASSWORD` and `REDIS_PASSWORD` (it builds
`DATABASE_URL` and `REDIS_URL` for the backend container from them).

Frontend:

```env
BACKEND_URL=http://localhost:3001
NEXT_PUBLIC_BACKEND_URL=http://localhost:3001
PORT=3000
```

Inside Docker, the frontend server uses `BACKEND_URL=http://backend:3001` so server-side rendering can reach the backend container.

## Recommended Verification

```bash
docker compose up -d --build
```

```bash
curl http://localhost:3001/health
```

```bash
cd backend
npm run build
npm test
npm audit --omit=dev
```

```bash
cd frontend
npm run typecheck
npm run build
npm audit --omit=dev
```
