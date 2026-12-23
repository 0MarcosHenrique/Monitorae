/**
 * Proteção do seed. O seed é DESTRUTIVO (apaga todas as tabelas), então só roda
 * quando TODAS as condições abaixo forem satisfeitas. Esta função precisa ser
 * chamada antes de qualquer operação no banco.
 *
 * Execução segura (exemplo):
 *   APP_ENV=development \
 *   SEED_CONFIRM_DESTRUCTIVE=delete-all-data \
 *   SEED_TARGET_DATABASE=<nome do banco em DATABASE_URL> \
 *   DATABASE_URL=postgresql://...@localhost:5432/<nome do banco> \
 *   npm run prisma:seed
 */

export const SEED_CONFIRMATION_PHRASE = 'delete-all-data'

const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'postgres'])

export class SeedGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SeedGuardError'
  }
}

type Env = Record<string, string | undefined>

export const assertSeedAllowed = (env: Env) => {
  if ((env.NODE_ENV || '').trim().toLowerCase() === 'production') {
    throw new SeedGuardError('Seed blocked: NODE_ENV is "production".')
  }

  const appEnv = (env.APP_ENV || '').trim().toLowerCase()

  if (appEnv !== 'development' && appEnv !== 'test') {
    throw new SeedGuardError('Seed blocked: set APP_ENV explicitly to "development" or "test".')
  }

  if (env.SEED_CONFIRM_DESTRUCTIVE !== SEED_CONFIRMATION_PHRASE) {
    throw new SeedGuardError(
      `Seed blocked: this seed DELETES ALL DATA. Set SEED_CONFIRM_DESTRUCTIVE=${SEED_CONFIRMATION_PHRASE} to confirm.`,
    )
  }

  if (!env.DATABASE_URL) {
    throw new SeedGuardError('Seed blocked: DATABASE_URL is not set.')
  }

  let url: URL

  try {
    url = new URL(env.DATABASE_URL)
  } catch {
    throw new SeedGuardError('Seed blocked: DATABASE_URL is not a valid URL.')
  }

  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') {
    throw new SeedGuardError('Seed blocked: DATABASE_URL must be a PostgreSQL URL.')
  }

  // O parâmetro "host" pode redirecionar a conexão (ex.: socket) para outro destino.
  if (url.searchParams.has('host')) {
    throw new SeedGuardError('Seed blocked: DATABASE_URL must not use the "host" query parameter.')
  }

  const host = url.hostname.toLowerCase()
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''))

  if (!ALLOWED_HOSTS.has(host)) {
    throw new SeedGuardError(`Seed blocked: database host "${host}" is not a local development host.`)
  }

  if (!database) {
    throw new SeedGuardError('Seed blocked: DATABASE_URL has no database name.')
  }

  if (env.SEED_TARGET_DATABASE !== database) {
    throw new SeedGuardError(
      `Seed blocked: set SEED_TARGET_DATABASE to the exact database name being wiped ("${database}").`,
    )
  }

  return { host, database }
}
