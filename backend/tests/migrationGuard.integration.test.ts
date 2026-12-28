/**
 * Segurança operacional de migrations (01C.12B-1.2, parte A) com PostgreSQL DESCARTÁVEL: o mecanismo real
 * (`scripts/migration-guard.js`, o mesmo que o compose executa) contra bancos criados dentro do container de teste.
 * Nenhum teste toca no Postgres/Redis de desenvolvimento nem em containers de desenvolvimento.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { backendDir, cleanEnv } from './helpers/childProcess'
import { assertDisposableDatabase } from './helpers/isolation'
import { dockerAvailable, startTestInfra, type TestInfra } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const PRISMA_CLI = require.resolve('prisma/build/index.js')
const GUARD = path.join(backendDir, 'scripts', 'migration-guard.js')
const repoRoot = path.resolve(backendDir, '..')
const OLD = ['20260606000000_init', '20260606010000_add_user_password_hash']
const ALL = [...OLD, '20261228000000_add_alert_delivery', '20261229000000_harden_alert_delivery_guard', '20261230000000_allow_skipped_not_configured']

let infra: TestInfra
const transcript: string[] = []

before(async () => {
  if (!skip) infra = await startTestInfra()
})
after(() => {
  if (!skip) infra?.cleanup()
})

const spawnNode = (args: string[], env: Record<string, string>, cwd = backendDir) =>
  new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: cleanEnv(env) })
    let out = ''

    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.on('error', reject)
    child.on('close', (code) => {
      transcript.push(out)
      resolve({ code, out })
    })
  })

const psql = (database: string, sql: string) => {
  const result = spawnSync('docker', ['exec', infra.pgName, 'psql', '-U', 'testuser', '-d', database, '-tAc', sql], { encoding: 'utf8' })

  assert.equal(result.status, 0, result.stderr)

  return result.stdout.trim()
}

const newDb = () => {
  const name = `monitorae_test_mg${randomBytes(4).toString('hex')}`
  const url = infra.databaseUrl.replace(/\/[^/]+$/, `/${name}`)

  assertDisposableDatabase(url)
  psql('postgres', `CREATE DATABASE ${name}`)

  return { name, url, token: `apply:127.0.0.1:${infra.pgPort}/${name}` }
}
const applied = (db: { name: string }) => psql(db.name, `SELECT migration_name FROM _prisma_migrations ORDER BY 1`).split('\n').filter(Boolean)
const hasDeliveryTable = (db: { name: string }) => psql(db.name, `SELECT to_regclass('public."AlertDelivery"') IS NOT NULL`) === 't'

/** Versão ANTERIOR do banco: só as duas primeiras migrations (opcionalmente mais uma, ruim, que falha). */
const deployOld = async (db: { url: string }, extra?: { name: string; sql: string }) => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'monitorae-guard-'))

  try {
    mkdirSync(path.join(work, 'prisma', 'migrations'), { recursive: true })
    cpSync(path.join(backendDir, 'prisma', 'schema.prisma'), path.join(work, 'prisma', 'schema.prisma'))
    for (const name of OLD) cpSync(path.join(backendDir, 'prisma', 'migrations', name), path.join(work, 'prisma', 'migrations', name), { recursive: true })
    if (extra) {
      mkdirSync(path.join(work, 'prisma', 'migrations', extra.name))
      writeFileSync(path.join(work, 'prisma', 'migrations', extra.name, 'migration.sql'), extra.sql)
    }
    writeFileSync(path.join(work, 'prisma', 'migrations', 'migration_lock.toml'), 'provider = "postgresql"\n')

    return await spawnNode([PRISMA_CLI, 'migrate', 'deploy', '--schema', path.join(work, 'prisma', 'schema.prisma')], { DATABASE_URL: db.url })
  } finally {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {
      // arquivo temporário preso no Windows: irrelevante para o resultado
    }
  }
}
const deployAll = (db: { url: string }) => spawnNode([PRISMA_CLI, 'migrate', 'deploy'], { DATABASE_URL: db.url })
const guard = (command: 'check' | 'apply', db: { url: string }, env: Record<string, string> = {}) => spawnNode([GUARD, command], { DATABASE_URL: db.url, DB_CHECK_ATTEMPTS: '1', ...env })
const dev = { MIGRATE_ENV: 'development' }

describe('01C.12B-1.2 A: startup check never applies migrations; manual apply is explicit', { skip }, () => {
  it('1: an up-to-date database allows startup', async () => {
    const db = newDb()

    assert.equal((await deployAll(db)).code, 0)

    const result = await guard('check', db)

    assert.equal(result.code, 0, result.out)
    assert.match(result.out, /compat/)
  })

  it('2+3: a pending migration blocks startup and is NOT applied by it', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)

    const result = await guard('check', db)

    assert.equal(result.code, 3, result.out)
    assert.match(result.out, /pendentes: 20261228000000_add_alert_delivery/)
    assert.match(result.out, /NUNCA aplica/)
    assert.deepEqual(applied(db), OLD)
    assert.equal(hasDeliveryTable(db), false)
  })

  it('4: a valid MIGRATE_CONFIRM (and MIGRATE_ENV) does not turn the startup check into a migration run', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)

    const result = await guard('check', db, { ...dev, MIGRATE_CONFIRM: db.token })

    assert.equal(result.code, 3, result.out)
    assert.deepEqual(applied(db), OLD)
    assert.equal(hasDeliveryTable(db), false)

    const { check } = require(GUARD) as { check: () => unknown }

    assert.doesNotMatch(check.toString(), /env\.MIGRATE_|runDeploy|apply\(|spawn/, 'the check path must have no code path that confirms or deploys')
  })

  it('5: missing confirmation is refused (and says what the target is)', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)

    const result = await guard('apply', db, dev)

    assert.equal(result.code, 2, result.out)
    assert.match(result.out, /Confirmação ausente/)
    assert.deepEqual(applied(db), OLD)
  })

  it('6: an incorrect confirmation is refused (wrong database, wrong port, wrong verb)', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)
    for (const confirm of [`apply:127.0.0.1:${infra.pgPort}/outro_banco`, `apply:127.0.0.1:${infra.pgPort + 1}/${db.name}`, `apply:localhost:${infra.pgPort}/${db.name}`, db.name, `yes`]) {
      const result = await guard('apply', db, { ...dev, MIGRATE_CONFIRM: confirm })

      assert.equal(result.code, 2, `${confirm}: ${result.out}`)
      assert.match(result.out, /Confirmação incorreta/)
    }

    assert.deepEqual(applied(db), OLD)
  })

  it('7: an unauthorised destination is refused even with a matching confirmation (environment, production, remote host, redirecting parameters)', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)

    const password = new URL(db.url).password
    const cases: [string, Record<string, string>][] = [
      ['no MIGRATE_ENV', { MIGRATE_CONFIRM: db.token }],
      ['MIGRATE_ENV=production', { MIGRATE_ENV: 'production', MIGRATE_CONFIRM: db.token }],
      ['NODE_ENV=production', { ...dev, NODE_ENV: 'production', MIGRATE_CONFIRM: db.token }],
      ['remote host', { ...dev, DATABASE_URL: `postgresql://u:${password}@db.example.com:5432/${db.name}`, MIGRATE_CONFIRM: `apply:db.example.com:5432/${db.name}` }],
      ['remote host, same database name as the allowed one', { ...dev, DATABASE_URL: `postgresql://u:${password}@10.0.0.5:${infra.pgPort}/${db.name}`, MIGRATE_CONFIRM: `apply:10.0.0.5:${infra.pgPort}/${db.name}` }],
      ['host= parameter', { ...dev, DATABASE_URL: `${db.url}?host=db.example.com`, MIGRATE_CONFIRM: db.token }],
      ['invalid database name', { ...dev, DATABASE_URL: `postgresql://u:${password}@127.0.0.1:${infra.pgPort}/a-b;c`, MIGRATE_CONFIRM: `apply:127.0.0.1:${infra.pgPort}/a-b;c` }],
    ]

    for (const [label, env] of cases) {
      const result = await guard('apply', db, env)

      assert.equal(result.code, 2, `${label}: ${result.out}`)
      assert.doesNotMatch(result.out, /Aplicando/)
    }

    assert.deepEqual(applied(db), OLD)
  })

  it('8: the correct confirmation allows the manual application; startup is allowed afterwards', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)

    const result = await guard('apply', db, { ...dev, MIGRATE_CONFIRM: db.token })

    assert.equal(result.code, 0, result.out)
    assert.deepEqual(applied(db), ALL)
    assert.equal(hasDeliveryTable(db), true)
    assert.equal((await guard('check', db)).code, 0)
    // idempotente: sem pendências não há o que aplicar
    assert.match((await guard('apply', db, { ...dev, MIGRATE_CONFIRM: db.token })).out, /Nada a aplicar/)
  })

  it('9: a failed migration blocks startup and the manual flow refuses to continue over it', async () => {
    const db = newDb()
    const bad = await deployOld(db, { name: '20261229000000_broken', sql: 'CREATE TABLE definitely_broken (;' })

    assert.notEqual(bad.code, 0)

    const result = await guard('check', db)

    assert.equal(result.code, 3, result.out)
    assert.match(result.out, /com falha: 20261229000000_broken/)

    const manual = await guard('apply', db, { ...dev, MIGRATE_CONFIRM: db.token })

    assert.equal(manual.code, 3, manual.out)
    assert.equal(hasDeliveryTable(db), false)
  })

  it('10: restarts (the restart policy running the check again) never apply anything, on a pending and on an up-to-date database', async () => {
    const pendingDb = newDb()
    const currentDb = newDb()

    assert.equal((await deployOld(pendingDb)).code, 0)
    assert.equal((await deployAll(currentDb)).code, 0)

    const snapshot = (db: { name: string }) => psql(db.name, `SELECT count(*) || ':' || coalesce(max(finished_at)::text, '') FROM _prisma_migrations`)
    const before = [snapshot(pendingDb), snapshot(currentDb)]

    for (let i = 0; i < 3; i++) {
      assert.equal((await guard('check', pendingDb)).code, 3)
      assert.equal((await guard('check', currentDb)).code, 0)
    }

    assert.deepEqual([snapshot(pendingDb), snapshot(currentDb)], before)
    assert.equal(hasDeliveryTable(pendingDb), false)
  })

  it('13: a stale container still running the OLD command (`npm run prisma:deploy`) fails closed instead of applying migrations', async () => {
    const db = newDb()

    assert.equal((await deployOld(db)).code, 0)

    const script = JSON.parse(readFileSync(path.join(backendDir, 'package.json'), 'utf8')).scripts['prisma:deploy'] as string

    assert.match(script, /^node scripts\/migration-guard\.js deploy-disabled$/)

    const result = await spawnNode(script.split(' ').slice(1), { DATABASE_URL: db.url, MIGRATE_ENV: 'development', MIGRATE_CONFIRM: db.token })

    assert.equal(result.code, 2, result.out)
    assert.match(result.out, /desativado/)
    assert.deepEqual(applied(db), OLD)
  })

  it('11: no output of any run contains credentials or the full URL (including unreachable and wrong-password targets)', async () => {
    const db = newDb()
    const url = new URL(db.url)

    assert.equal((await deployOld(db)).code, 0)

    const unreachable = await guard('check', { url: db.url.replace(`:${infra.pgPort}/`, ':1/') })
    const badPassword = await guard('check', { url: db.url.replace(url.password, 'wrong-password-sentinel') })

    assert.equal(unreachable.code, 4, unreachable.out)
    assert.equal(badPassword.code, 4, badPassword.out)
    assert.match(unreachable.out + badPassword.out, /Não foi possível verificar/)

    const all = transcript.join('\n')

    assert.ok(all.length > 0)
    for (const secret of [url.password, 'wrong-password-sentinel', infra.redisPassword]) assert.ok(!all.includes(secret), 'a credential leaked into the output')
    assert.doesNotMatch(all, /postgres(ql)?:\/\//i)
  })
})

describe('01C.12B-1.2 A: effective Docker Compose configuration has no automatic migration path', { skip }, () => {
  const compose = (profiles: string[]) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'monitorae-compose-'))
    const envFile = path.join(dir, 'fake.env')

    // Valores fictícios: o compose nunca lê o .env real nesta verificação.
    writeFileSync(envFile, ['POSTGRES_USER=fake_user', 'POSTGRES_PASSWORD=fake_pg_password_sentinel', 'POSTGRES_DB=fake_db', 'REDIS_PASSWORD=fake_redis_password_sentinel', 'AUTH_TOKEN_SECRET=fake_auth_secret_sentinel_0123456789abcdef0123456789abcdef'].join('\n'))

    try {
      const args = ['compose', '--env-file', envFile, '-f', path.join(repoRoot, 'docker-compose.yml'), ...profiles.flatMap((p) => ['--profile', p]), 'config', '--format', 'json']
      const result = spawnSync('docker', args, { encoding: 'utf8', cwd: repoRoot, env: cleanEnv(Object.fromEntries(['APPDATA', 'LOCALAPPDATA', 'ProgramData', 'ProgramFiles', 'DOCKER_HOST', 'DOCKER_CONFIG'].filter((k) => process.env[k]).map((k) => [k, process.env[k] as string]))) })

      assert.equal(result.status, 0, `docker compose config failed: ${String(result.stderr).split('\n')[0].slice(0, 200)}`)

      return JSON.parse(result.stdout) as { services: Record<string, { command?: string[] | string; entrypoint?: string[] | string; restart?: string; ports?: unknown[]; profiles?: string[] }> }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const text = (value: string[] | string | undefined) => (Array.isArray(value) ? value.join(' ') : (value ?? ''))
  const DANGEROUS = /migrate\s+(deploy|dev|reset)|db\s+push|prisma:deploy|prisma:migrate/

  it('12: no service runs migrations on its own; backend only verifies; `migrate` exists only under its profile, without restart or ports', () => {
    const base = compose([])
    const withProfile = compose(['migrate'])
    const scripts = JSON.parse(readFileSync(path.join(backendDir, 'package.json'), 'utf8')).scripts as Record<string, string>
    const expand = (command: string, seen = new Set<string>()): string => {
      let out = command

      for (const match of command.matchAll(/npm run (\S+)/g)) {
        if (!seen.has(match[1])) {
          seen.add(match[1])
          out += ` ${expand(scripts[match[1]] ?? '', seen)}`
        }
      }

      return out
    }

    assert.ok(!('migrate' in base.services), 'the migrate service must not exist without its profile')
    assert.deepEqual(withProfile.services.migrate.profiles, ['migrate'])
    assert.equal(withProfile.services.migrate.restart, 'no')
    assert.equal(withProfile.services.migrate.ports, undefined)

    for (const [name, service] of Object.entries(base.services)) {
      assert.doesNotMatch(expand(text(service.command)) + text(service.entrypoint), DANGEROUS, `${name} has an automatic migration path`)
    }

    const backend = text(base.services.backend.command)

    assert.match(backend, /npm run db:check/)
    assert.ok(backend.indexOf('db:check') < backend.indexOf('npm run dev'), 'the check must run before the application starts')
    assert.equal(base.services.backend.restart, 'on-failure:3')
    assert.equal(base.services.postgres.restart, 'always', 'other services keep their restart policy')
    assert.match(text(withProfile.services.migrate.command), /migration-guard\.js apply/)
    assert.doesNotMatch(readFileSync(path.join(backendDir, 'Dockerfile'), 'utf8'), DANGEROUS)
    assert.ok(!JSON.stringify(base).includes('MIGRATE_CONFIRM'), 'no service carries a standing confirmation')
  })
})
