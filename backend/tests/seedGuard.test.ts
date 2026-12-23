import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertSeedAllowed, SeedGuardError, SEED_CONFIRMATION_PHRASE } from '../prisma/seedGuard'
import { runScript } from './helpers/childProcess'

const allowedEnv = (overrides: Record<string, string | undefined> = {}) => ({
  APP_ENV: 'development',
  SEED_CONFIRM_DESTRUCTIVE: SEED_CONFIRMATION_PHRASE,
  SEED_TARGET_DATABASE: 'monitorae_scratch',
  DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/monitorae_scratch',
  ...overrides,
})

const blocked = (env: Record<string, string | undefined>, pattern: RegExp) => {
  assert.throws(() => assertSeedAllowed(env), (error: unknown) => error instanceof SeedGuardError && pattern.test(error.message))
}

describe('seed guard (unit)', () => {
  it('allows a fully confirmed local development target', () => {
    assert.deepEqual(assertSeedAllowed(allowedEnv()), { host: '127.0.0.1', database: 'monitorae_scratch' })
    assert.equal(assertSeedAllowed(allowedEnv({ APP_ENV: 'test', DATABASE_URL: 'postgresql://u:p@localhost:5432/monitorae_scratch' })).host, 'localhost')
    assert.equal(assertSeedAllowed(allowedEnv({ DATABASE_URL: 'postgresql://u:p@postgres:5432/monitorae_scratch' })).host, 'postgres')
  })

  it('blocks production, even when everything else is confirmed', () => {
    blocked(allowedEnv({ NODE_ENV: 'production' }), /production/)
    blocked(allowedEnv({ NODE_ENV: ' Production ' }), /production/)
  })

  it('blocks when the environment is not explicitly development or test', () => {
    blocked(allowedEnv({ APP_ENV: undefined }), /APP_ENV/)
    blocked(allowedEnv({ APP_ENV: 'staging' }), /APP_ENV/)
    blocked(allowedEnv({ APP_ENV: 'production' }), /APP_ENV/)
  })

  it('blocks without the explicit destructive confirmation', () => {
    blocked(allowedEnv({ SEED_CONFIRM_DESTRUCTIVE: undefined }), /DELETES ALL DATA/)
    blocked(allowedEnv({ SEED_CONFIRM_DESTRUCTIVE: 'yes' }), /DELETES ALL DATA/)
  })

  it('blocks non-local database hosts and the "host" query override', () => {
    blocked(allowedEnv({ DATABASE_URL: 'postgresql://u:p@db.prod.example.com:5432/monitorae_scratch' }), /not a local development host/)
    blocked(allowedEnv({ DATABASE_URL: 'postgresql://u:p@10.0.0.5:5432/monitorae_scratch' }), /not a local development host/)
    blocked(allowedEnv({ DATABASE_URL: 'postgresql://u:p@localhost:5432/monitorae_scratch?host=db.prod.example.com' }), /"host" query parameter/)
  })

  it('blocks when the target database is missing, malformed or not confirmed by name', () => {
    blocked(allowedEnv({ DATABASE_URL: undefined }), /DATABASE_URL is not set/)
    blocked(allowedEnv({ DATABASE_URL: 'not a url' }), /valid URL/)
    blocked(allowedEnv({ DATABASE_URL: 'mysql://u:p@localhost/db' }), /PostgreSQL/)
    blocked(allowedEnv({ SEED_TARGET_DATABASE: undefined }), /SEED_TARGET_DATABASE/)
    blocked(allowedEnv({ SEED_TARGET_DATABASE: 'another_db' }), /SEED_TARGET_DATABASE/)
  })

  it('never includes the database password in error messages', () => {
    assert.throws(
      () => assertSeedAllowed(allowedEnv({ DATABASE_URL: 'postgresql://u:SUPER-SECRET-PW@db.prod.example.com/x' })),
      (error: unknown) => error instanceof Error && !error.message.includes('SUPER-SECRET-PW'),
    )
  })
})

// O banco abaixo é inalcançável (porta 1): se o guard deixasse passar, o erro seria de conexão.
describe('seed guard (running prisma/seed.ts)', () => {
  const unreachable = 'postgresql://u:p@127.0.0.1:1/monitorae_scratch'

  const cases: Array<[string, Record<string, string>, RegExp]> = [
    ['production', { NODE_ENV: 'production', APP_ENV: 'development', SEED_CONFIRM_DESTRUCTIVE: SEED_CONFIRMATION_PHRASE, SEED_TARGET_DATABASE: 'monitorae_scratch' }, /production/],
    ['no explicit authorization', { APP_ENV: 'development', SEED_TARGET_DATABASE: 'monitorae_scratch' }, /DELETES ALL DATA/],
    ['no APP_ENV', { SEED_CONFIRM_DESTRUCTIVE: SEED_CONFIRMATION_PHRASE, SEED_TARGET_DATABASE: 'monitorae_scratch' }, /APP_ENV/],
    ['unconfirmed database name', { APP_ENV: 'development', SEED_CONFIRM_DESTRUCTIVE: SEED_CONFIRMATION_PHRASE }, /SEED_TARGET_DATABASE/],
  ]

  for (const [name, env, pattern] of cases) {
    it(`blocks before any database operation: ${name}`, async () => {
      const result = await runScript('prisma/seed.ts', { DATABASE_URL: unreachable, ...env })

      assert.equal(result.code, 1)
      assert.match(result.stderr, /\[SEED\] Seed blocked/)
      assert.match(result.stderr, pattern)
      // Nenhuma etapa do seed (nem conexão) foi iniciada.
      assert.doesNotMatch(result.stdout, /Iniciando o seeding/)
      assert.doesNotMatch(result.stderr, /ECONNREFUSED|PrismaClient|Can't reach database/)
    })
  }

  it('blocks a non-local host before any database operation', async () => {
    const result = await runScript('prisma/seed.ts', {
      DATABASE_URL: 'postgresql://u:p@db.prod.example.com:5432/monitorae_scratch',
      APP_ENV: 'development',
      SEED_CONFIRM_DESTRUCTIVE: SEED_CONFIRMATION_PHRASE,
      SEED_TARGET_DATABASE: 'monitorae_scratch',
    })

    assert.equal(result.code, 1)
    assert.match(result.stderr, /not a local development host/)
    assert.doesNotMatch(result.stdout, /Iniciando o seeding/)
  })
})
