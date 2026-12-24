# Rotating PostgreSQL credentials on an existing volume

> **Status: procedure only. Nothing here is executed automatically. Review it and run it yourself (or approve it first).**

## Why this is needed

The `POSTGRES_USER`, `POSTGRES_PASSWORD` and `POSTGRES_DB` variables are applied **only when the data
directory is first created**. If your `postgres-data` volume was created with the old default credentials,
changing `.env` does **not** change the password inside the existing database, and the backend would fail to
connect. The old default credentials were public (they were versioned), and the old compose file published
PostgreSQL on all interfaces, so treat the database password as exposed and rotate it.

Do **not** run `docker compose down -v` and do not delete the volume: that destroys your data.

## Procedure (keeps your data)

1. **Back up first** (writes a plain SQL dump on your machine; store it outside the repository):

   ```bash
   docker exec monitorae-postgres pg_dump -U <current-user> -d <database> > monitorae-backup.sql
   ```

2. **Generate the new password** (hex is URL-safe):

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. **Change it inside the running database.** The official image trusts local socket connections, so no
   current password is needed, and using `\password` keeps the new one out of shell history and `ps`:

   ```bash
   docker exec -it monitorae-postgres psql -U <current-user> -d <database>
   ```

   then, at the `psql` prompt: `\password <current-user>` (paste the new password twice) and `\q`.

   > If you also want a different **user name**, create it with `CREATE ROLE ... LOGIN PASSWORD ...` and
   > transfer ownership (`REASSIGN OWNED BY`) before updating `.env`. Keeping the same user name and
   > rotating only the password is simpler and recommended.

4. **Update `.env`**: set `POSTGRES_USER` (unchanged), `POSTGRES_PASSWORD` (new), `POSTGRES_DB`
   (unchanged), plus the new `REDIS_PASSWORD` and `AUTH_TOKEN_SECRET`.

5. **Restart the stack with the new configuration** (no `-v`):

   ```bash
   docker compose up -d
   ```

   Redis has no persistent volume, so it simply starts with the new password; the scheduler re-creates the
   repeatable jobs at boot. Changing `AUTH_TOKEN_SECRET` invalidates CSRF tokens (the frontend refetches them). Sessions live in Redis (`monitorae:session:*`); to force every user to log in again, delete those keys.

6. **Verify**: `curl http://localhost:3001/health`, log in, and confirm your monitors are still listed.

## Troubleshooting

- **`ports are not available: exposing port TCP 127.0.0.1:5432`** when running `docker compose up -d`: another
  process (often a PostgreSQL Windows service) already uses that port. This does not affect your data. Set
  `POSTGRES_HOST_PORT` to a free port (for example 5433) in `.env`, update the port in `backend/.env` for host
  tooling, and run `docker compose up -d` again. Find the owner with `netstat -ano | findstr :5432`.
- To confirm the old password no longer works, test over TCP with the container's own address
  (`psql -h "$(hostname -i)"`): connections to `127.0.0.1` *inside* the container are trusted by the official image.

## Rollback

Restore the previous `.env` values only if you have not yet changed the password in step 3. After step 3,
use the new password; the dump from step 1 lets you recreate the database if anything goes wrong.
