/**
 * 01C.12B-1.2 (B): endurecimento do trigger `alert_delivery_guard` (migration 20261229000000). PostgreSQL DESCARTÁVEL.
 * Reproduz as lacunas num banco na versão ANTERIOR, aplica a migration nova pelo CLI e prova a rejeição depois; confere dados,
 * catálogos do PostgreSQL (o `migrate diff` não enxerga trigger/CHECK/índice parcial) e faz teste de mutação do próprio SQL.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { backendDir, cleanEnv } from './helpers/childProcess'
import { assertDisposableDatabase } from './helpers/isolation'
import { dockerAvailable, startTestInfra, type TestInfra } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const PRISMA_CLI = require.resolve('prisma/build/index.js')
const MIGRATIONS = path.join(backendDir, 'prisma', 'migrations')
const HARDEN = '20261229000000_harden_alert_delivery_guard'
const SKIP_MIG = '20261230000000_allow_skipped_not_configured'
const BEFORE = ['20260606000000_init', '20260606010000_add_user_password_hash', '20261228000000_add_alert_delivery']
const HARDEN_SQL = readFileSync(path.join(MIGRATIONS, HARDEN, 'migration.sql'), 'utf8')
const SKIP_SQL = readFileSync(path.join(MIGRATIONS, SKIP_MIG, 'migration.sql'), 'utf8')

let infra: TestInfra

before(async () => {
  if (!skip) infra = await startTestInfra()
})
after(() => {
  if (!skip) infra?.cleanup()
})

const cli = (args: string[], env: Record<string, string>) =>
  new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [PRISMA_CLI, ...args], { cwd: backendDir, env: cleanEnv(env) })
    let out = ''

    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out }))
  })
const psql = (database: string, sql: string) => {
  const result = spawnSync('docker', ['exec', infra.pgName, 'psql', '-U', 'testuser', '-d', database, '-tAc', sql], { encoding: 'utf8' })

  assert.equal(result.status, 0, result.stderr)

  return result.stdout.trim()
}
const newDb = () => {
  const name = `monitorae_test_gd${randomBytes(4).toString('hex')}`
  const url = infra.databaseUrl.replace(/\/[^/]+$/, `/${name}`)

  assertDisposableDatabase(url)
  psql('postgres', `CREATE DATABASE ${name}`)

  return { name, url }
}
/** Banco na versão ANTERIOR: só as três primeiras migrations (cópia temporária; o diretório real nunca é alterado). */
const deployBefore = async (db: { url: string }, names: string[] = BEFORE) => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'monitorae-guardsql-'))

  try {
    mkdirSync(path.join(work, 'prisma', 'migrations'), { recursive: true })
    cpSync(path.join(backendDir, 'prisma', 'schema.prisma'), path.join(work, 'prisma', 'schema.prisma'))
    for (const name of names) cpSync(path.join(MIGRATIONS, name), path.join(work, 'prisma', 'migrations', name), { recursive: true })
    writeFileSync(path.join(work, 'prisma', 'migrations', 'migration_lock.toml'), 'provider = "postgresql"\n')

    const result = await cli(['migrate', 'deploy', '--schema', path.join(work, 'prisma', 'schema.prisma')], { DATABASE_URL: db.url })

    assert.equal(result.code, 0, result.out)
  } finally {
    try {
      rmSync(work, { recursive: true, force: true })
    } catch {
      // arquivo temporário preso no Windows: irrelevante
    }
  }
}
const deployAll = async (db: { url: string }) => assert.equal((await cli(['migrate', 'deploy'], { DATABASE_URL: db.url })).code, 0)

type State = 'pending' | 'unstarted' | 'started' | 'reclaimed'
let seedCounter = 0
/** Cria usuário/monitor/alerta e leva a entrega ao estado pedido SOMENTE por atualizações legítimas. */
const seed = async (client: PrismaClient, state: State): Promise<string> => {
  const n = `${Date.now()}${seedCounter++}${randomBytes(2).toString('hex')}`
  const user = await client.user.create({ data: { email: `g-${n}@example.test`, name: 'G', slug: `g-${n}`, passwordHash: 'x' } })
  const endpoint = await client.endpoint.create({ data: { userId: user.id, name: 'g', url: 'https://api.example.com', expectedStatus: [200], interval: 60 } })
  const alert = await client.alert.create({ data: { endpointId: endpoint.id, type: 'DOWN', channel: 'DISCORD', message: 'm' } })
  const id = randomBytes(8).toString('hex')
  const run = (sql: string) => client.$executeRawUnsafe(sql)
  const claim = (token: string) => run(`UPDATE "AlertDelivery" SET "status"='PROCESSING',"claimToken"='${token}',"claimedBy"='worker-a',"claimExpiresAt"=now()+interval '10 minutes',"updatedAt"=now() WHERE "id"='${id}'`)

  await run(`INSERT INTO "AlertDelivery" ("id","alertId","endpointId","userId","channel","updatedAt") VALUES ('${id}','${alert.id}','${endpoint.id}','${user.id}','DISCORD',now())`)
  if (state === 'pending') return id
  await claim('tok-a')
  if (state === 'unstarted') return id
  await run(`UPDATE "AlertDelivery" SET "attemptStartedAt"=now(),"lastAttemptAt"=now(),"attempts"="attempts"+1,"updatedAt"=now() WHERE "id"='${id}'`)
  if (state === 'started') return id
  await run(`UPDATE "AlertDelivery" SET "status"='PENDING',"lastErrorCode"='OUTCOME_UNKNOWN',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL,"updatedAt"=now() WHERE "id"='${id}'`)
  await claim('tok-b')

  return id
}

type Probe = { name: string; state: State; set: string; refused: RegExp; message?: string }
const CLEAR = `"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL`
const PROBES: Probe[] = [
  { name: 'claimToken replaced', state: 'started', set: `"claimToken"='tok-stolen'`, refused: /claim ownership is immutable/, message: 'AlertDelivery claim ownership is immutable while PROCESSING' },
  { name: 'claimedBy replaced', state: 'unstarted', set: `"claimedBy"='worker-b'`, refused: /claim ownership is immutable/, message: 'AlertDelivery claim ownership is immutable while PROCESSING' },
  { name: 'attemptStartedAt erased', state: 'started', set: `"attemptStartedAt"=NULL`, refused: /started attempt cannot be erased or restarted/, message: 'AlertDelivery started attempt cannot be erased or restarted' },
  { name: 'attempt restarted (new start time)', state: 'started', set: `"attemptStartedAt"=now()+interval '1 second'`, refused: /started attempt cannot be erased or restarted/ },
  { name: 'maxAttempts raised while PENDING', state: 'pending', set: `"maxAttempts"=20`, refused: /maxAttempts is immutable/, message: 'AlertDelivery maxAttempts is immutable' },
  { name: 'maxAttempts raised while PROCESSING', state: 'unstarted', set: `"maxAttempts"=20`, refused: /maxAttempts is immutable/ },
  { name: 'attempts +1 without starting', state: 'unstarted', set: `"attempts"="attempts"+1`, refused: /attempts may only grow/, message: 'AlertDelivery attempts may only grow, by one, when an attempt starts' },
  { name: 'start with attempts +2', state: 'unstarted', set: `"attemptStartedAt"=now(),"lastAttemptAt"=now(),"attempts"="attempts"+2`, refused: /attempts may only grow/ },
  { name: 'infraFailures +1 while the attempt is started', state: 'started', set: `"status"='PENDING',"infraFailures"="infraFailures"+1,${CLEAR}`, refused: /infraFailures may only grow/, message: 'AlertDelivery infraFailures may only grow, by one, when an unstarted claim ends' },
  { name: 'infraFailures +2 on an unstarted release', state: 'unstarted', set: `"status"='PENDING',"infraFailures"="infraFailures"+2,${CLEAR}`, refused: /infraFailures may only grow/ },
  { name: 'infraFailures +1 while claiming', state: 'pending', set: `"status"='PROCESSING',"infraFailures"="infraFailures"+1,"claimToken"='tok-x',"claimedBy"='w',"claimExpiresAt"=now()+interval '1 minute'`, refused: /infraFailures may only grow/ },
  { name: 'lease extended', state: 'unstarted', set: `"claimExpiresAt"=now()+interval '9 hours'`, refused: /lease cannot be changed/, message: 'AlertDelivery lease cannot be changed while PROCESSING' },
  { name: 'SENT without a started attempt (second round)', state: 'reclaimed', set: `"status"='SENT',"sentAt"=now(),${CLEAR}`, refused: /cannot be SENT without a started attempt/, message: 'AlertDelivery cannot be SENT without a started attempt' },
]

const outcome = async (client: PrismaClient, probe: Probe) => {
  const id = await seed(client, probe.state)

  try {
    await client.$executeRawUnsafe(`UPDATE "AlertDelivery" SET ${probe.set},"updatedAt"=now() WHERE "id"='${id}'`)

    return 'allowed' as const
  } catch (error) {
    return String((error as Error).message)
  }
}

/** Tudo o que o Prisma não modela, lido direto dos catálogos do PostgreSQL. */
const catalog = (db: { name: string }) => ({
  checks: psql(db.name, `SELECT conname || ' ' || md5(pg_get_constraintdef(oid)) FROM pg_constraint WHERE conrelid='"AlertDelivery"'::regclass AND contype='c' ORDER BY 1`),
  foreignKeys: psql(db.name, `SELECT conname FROM pg_constraint WHERE conrelid='"AlertDelivery"'::regclass AND contype='f' ORDER BY 1`),
  indexes: psql(db.name, `SELECT indexname || ' ' || md5(indexdef) FROM pg_indexes WHERE tablename IN ('AlertDelivery','Alert','Endpoint') AND schemaname='public' ORDER BY 1`),
  partial: psql(db.name, `SELECT indexname || ' :: ' || regexp_replace(indexdef, '^.* WHERE ', '') FROM pg_indexes WHERE tablename='AlertDelivery' AND indexdef LIKE '% WHERE %' ORDER BY 1`),
  trigger: psql(db.name, `SELECT tgenabled::text || ' ' || pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid='"AlertDelivery"'::regclass AND NOT tgisinternal`),
  functionBody: psql(db.name, `SELECT pg_get_functiondef('alert_delivery_guard'::regproc)`),
})

const dataHash = (db: { name: string }) =>
  ['User', 'Endpoint', 'Alert', 'AlertDelivery'].map((table) => psql(db.name, `SELECT '${table}' || ':' || count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY "id")), '') FROM "${table}" x`)).join('\n')

describe('01C.12B-1.2 B: hardened alert_delivery_guard', { skip }, () => {
  it('B1: the gaps are REPRODUCED on the previous version, the new migration preserves data and catalogs, and afterwards every gap is refused', async () => {
    const db = newDb()

    await deployBefore(db)

    const client = new PrismaClient({ datasources: { db: { url: db.url } } })

    try {
      // antes: todas as lacunas aceitas
      for (const probe of PROBES) assert.equal(await outcome(client, probe), 'allowed', `before the fix "${probe.name}" should be accepted`)

      // dados existentes em estados variados (inclusive terminais e em andamento)
      for (const state of ['pending', 'unstarted', 'started', 'reclaimed'] as const) await seed(client, state)

      const cancelled = await seed(client, 'pending')

      await client.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='TEST',"updatedAt"=now() WHERE "id"='${cancelled}'`)

      const dataBefore = dataHash(db)
      const catalogBefore = catalog(db)

      assert.doesNotMatch(catalogBefore.functionBody, /maxAttempts is immutable/)

      // aplicação incremental pelo CLI: só a migration nova está pendente
      assert.equal(psql(db.name, `SELECT count(*) FROM _prisma_migrations`), '3')
      await deployAll(db)
      assert.equal(psql(db.name, `SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL`), '5')

      // 15: dados preservados; nada além do corpo da função mudou nos catálogos
      assert.equal(dataHash(db), dataBefore)

      const catalogAfter = catalog(db)

      assert.deepEqual({ ...catalogAfter, functionBody: '' }, { ...catalogBefore, functionBody: '' })
      assert.match(catalogAfter.functionBody, /maxAttempts is immutable/)

      // depois: todas as lacunas recusadas, com a mensagem do invariante
      for (const probe of PROBES) {
        const result = await outcome(client, probe)

        assert.notEqual(result, 'allowed', `after the fix "${probe.name}" must be refused`)
        assert.match(result, probe.refused, probe.name)
      }

      const diff = await cli(['migrate', 'diff', '--from-url', db.url, '--to-schema-datamodel', path.join(backendDir, 'prisma', 'schema.prisma'), '--exit-code'], { DATABASE_URL: db.url })

      assert.equal(diff.code, 0, diff.out)
    } finally {
      await client.$disconnect()
    }
  })

  it('B2: a fresh database (all migrations) has the same catalog objects as the incremental path, verified in pg_catalog', async () => {
    const fresh = newDb()
    const incremental = newDb()

    await deployAll(fresh)
    await deployBefore(incremental)
    await deployAll(incremental)

    const a = catalog(fresh)

    assert.deepEqual(a, catalog(incremental))
    assert.match(a.trigger, /^O CREATE TRIGGER "AlertDelivery_guard_trg" BEFORE UPDATE ON public\."AlertDelivery" FOR EACH ROW EXECUTE FUNCTION alert_delivery_guard\(\)$/)
    assert.deepEqual(
      a.checks.split('\n').map((line) => line.split(' ')[0]),
      ['AlertDelivery_channel_chk', 'AlertDelivery_channelref_chk', 'AlertDelivery_claim_chk', 'AlertDelivery_counters_chk', 'AlertDelivery_error_chk', 'AlertDelivery_reason_chk', 'AlertDelivery_sent_chk', 'AlertDelivery_started_chk', 'AlertDelivery_status_chk'],
    )
    assert.deepEqual(a.foreignKeys.split('\n'), ['AlertDelivery_alertId_endpointId_channel_fkey', 'AlertDelivery_endpointId_userId_fkey'])
    assert.deepEqual(a.partial.split('\n'), [`AlertDelivery_claim_expiry_idx :: (status = 'PROCESSING'::text)`, `AlertDelivery_due_idx :: (status = 'PENDING'::text)`])
    for (const name of ['Alert_id_endpointId_channel_key', 'Endpoint_id_userId_key', 'AlertDelivery_alertId_channel_key', 'AlertDelivery_seq_key']) assert.match(a.indexes, new RegExp(`^${name} `, 'm'))

    const diff = await cli(['migrate', 'diff', '--from-url', fresh.url, '--to-schema-datamodel', path.join(backendDir, 'prisma', 'schema.prisma'), '--exit-code'], { DATABASE_URL: fresh.url })

    assert.equal(diff.code, 0, diff.out)
  })

  it('B3: mutation — removing any single invariant from the migration SQL makes its gap accepted again (the tests are sensitive)', async () => {
    const db = newDb()

    await deployAll(db)

    const client = new PrismaClient({ datasources: { db: { url: db.url } } })

    try {
      const messages = [...new Set(PROBES.filter((p) => p.message).map((p) => p.message as string))]

      for (const message of messages) {
        const escaped = message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const mutated = HARDEN_SQL.replace(new RegExp(`RAISE EXCEPTION '${escaped}'[^;]*;`), 'NULL;')

        assert.notEqual(mutated, HARDEN_SQL, `mutation for "${message}" did not change the SQL`)
        await client.$executeRawUnsafe(mutated)

        for (const probe of PROBES.filter((p) => p.message === message)) {
          assert.equal(await outcome(client, probe), 'allowed', `without "${message}", "${probe.name}" must slip through`)
        }
      }

      // restaurar a função real e confirmar que tudo volta a ser recusado
      await client.$executeRawUnsafe(HARDEN_SQL)
      for (const probe of PROBES) assert.notEqual(await outcome(client, probe), 'allowed', probe.name)
    } finally {
      await client.$disconnect()
    }
  })
})

// ----------------------------------------------------------------------------------------------------------------------
// 01C.12B-3.1: PROCESSING -> SKIPPED (NOT_CONFIGURED) somente antes de iniciar a tentativa.
// ----------------------------------------------------------------------------------------------------------------------
const SKIP_OK = `"status"='SKIPPED',"lastErrorCode"='NOT_CONFIGURED',${CLEAR}`
const SKIP_PROBES: Probe[] = [
  { name: 'unstarted claim -> SKIPPED NOT_CONFIGURED', state: 'unstarted', set: SKIP_OK, refused: /never/ },
  { name: 'PENDING -> SKIPPED', state: 'pending', set: SKIP_OK, refused: /Invalid AlertDelivery transition/ },
  { name: 'started attempt -> SKIPPED', state: 'started', set: SKIP_OK, refused: /can only be SKIPPED from an unstarted claim/, message: 'AlertDelivery can only be SKIPPED from an unstarted claim with reason NOT_CONFIGURED' },
  { name: 'unstarted claim -> SKIPPED with another reason', state: 'unstarted', set: `"status"='SKIPPED',"lastErrorCode"='HTTP_404',${CLEAR}`, refused: /can only be SKIPPED from an unstarted claim/, message: 'AlertDelivery can only be SKIPPED from an unstarted claim with reason NOT_CONFIGURED' },
  { name: 'SKIPPED consuming an attempt', state: 'unstarted', set: `${SKIP_OK},"attempts"="attempts"+1`, refused: /attempts may only grow/ },
  { name: 'SKIPPED charging infraFailures', state: 'unstarted', set: `${SKIP_OK},"infraFailures"="infraFailures"+1`, refused: /infraFailures may only grow/ },
  { name: 'SKIPPED keeping the claim', state: 'unstarted', set: `"status"='SKIPPED',"lastErrorCode"='NOT_CONFIGURED'`, refused: /AlertDelivery_claim_chk/ },
]

describe('01C.12B-3.1: PROCESSING -> SKIPPED for NOT_CONFIGURED', { skip }, () => {
  it('S1: on the previous schema the legitimate skip is refused; the incremental migration preserves data and catalogs, allows ONLY the legitimate skip and keeps terminals immutable', async () => {
    const db = newDb()

    await deployBefore(db, [...BEFORE, HARDEN])

    const client = new PrismaClient({ datasources: { db: { url: db.url } } })

    try {
      assert.match(await outcome(client, SKIP_PROBES[0]), /Invalid AlertDelivery transition/, 'before: the schema refuses PROCESSING -> SKIPPED')

      for (const state of ['pending', 'unstarted', 'started', 'reclaimed'] as const) await seed(client, state)

      const done = await seed(client, 'pending')

      await client.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='TEST',"updatedAt"=now() WHERE "id"='${done}'`)

      const dataBefore = dataHash(db)
      const catalogBefore = catalog(db)

      assert.equal(psql(db.name, `SELECT count(*) FROM _prisma_migrations`), '4')
      await deployAll(db)
      assert.equal(psql(db.name, `SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL`), '5')
      assert.equal(dataHash(db), dataBefore, 'historical data preserved')

      const catalogAfter = catalog(db)

      assert.deepEqual({ ...catalogAfter, functionBody: '' }, { ...catalogBefore, functionBody: '' })
      assert.match(catalogAfter.functionBody, /unstarted claim with reason NOT_CONFIGURED/)

      // o único skip legítimo passa; todos os demais continuam recusados
      assert.equal(await outcome(client, SKIP_PROBES[0]), 'allowed')
      for (const probe of SKIP_PROBES.slice(1)) {
        const result = await outcome(client, probe)

        assert.notEqual(result, 'allowed', probe.name)
        assert.match(result, probe.refused, probe.name)
      }

      // estado terminal SKIPPED imutável
      const id = await seed(client, 'unstarted')

      await client.$executeRawUnsafe(`UPDATE "AlertDelivery" SET ${SKIP_OK},"updatedAt"=now() WHERE "id"='${id}'`)
      for (const set of [`"status"='PENDING'`, `"lastErrorCode"='OTHER'`, `"status"='SENT',"sentAt"=now()`]) {
        await assert.rejects(client.$executeRawUnsafe(`UPDATE "AlertDelivery" SET ${set},"updatedAt"=now() WHERE "id"='${id}'`), /terminal state is immutable/)
      }

      // as invariantes anteriores continuam valendo
      for (const probe of PROBES) assert.match(await outcome(client, probe), probe.refused, probe.name)

      const diff = await cli(['migrate', 'diff', '--from-url', db.url, '--to-schema-datamodel', path.join(backendDir, 'prisma', 'schema.prisma'), '--exit-code'], { DATABASE_URL: db.url })

      assert.equal(diff.code, 0, diff.out)
    } finally {
      await client.$disconnect()
    }
  })

  it('S2: fresh database and migrated database reach the same catalog (triggers, checks, indexes, function body)', async () => {
    const fresh = newDb()
    const incremental = newDb()

    await deployAll(fresh)
    await deployBefore(incremental, [...BEFORE, HARDEN])
    await deployAll(incremental)
    assert.deepEqual(catalog(fresh), catalog(incremental))
    assert.equal(psql(fresh.name, `SELECT count(*) FROM pg_trigger WHERE tgrelid='"AlertDelivery"'::regclass AND NOT tgisinternal`), '1')
  })

  it('S3: mutation — dropping the SKIPPED restriction or the SKIPPED transition from the migration SQL is detected', async () => {
    const db = newDb()

    await deployAll(db)

    const client = new PrismaClient({ datasources: { db: { url: db.url } } })

    try {
      const message = SKIP_PROBES[2].message as string
      const mutations: [string, string, (r: string) => boolean][] = [
        ['restriction removed', SKIP_SQL.replace(new RegExp(`RAISE EXCEPTION '${message}'[^;]*;`), 'NULL;'), (r) => r === 'allowed'],
      ]

      assert.notEqual(mutations[0][1], SKIP_SQL)
      await client.$executeRawUnsafe(mutations[0][1])
      assert.equal(await outcome(client, SKIP_PROBES[2]), 'allowed', 'without the restriction a started attempt could be skipped')
      assert.equal(await outcome(client, SKIP_PROBES[3]), 'allowed', 'without the restriction any reason could be used')

      const noTransition = SKIP_SQL.replace("'FAILED','CANCELLED','SKIPPED'))", "'FAILED','CANCELLED'))")

      assert.notEqual(noTransition, SKIP_SQL)
      await client.$executeRawUnsafe(noTransition)
      assert.match(await outcome(client, SKIP_PROBES[0]), /Invalid AlertDelivery transition/, 'without the transition the legitimate skip is refused')

      await client.$executeRawUnsafe(SKIP_SQL)
      assert.equal(await outcome(client, SKIP_PROBES[0]), 'allowed')
      assert.notEqual(await outcome(client, SKIP_PROBES[2]), 'allowed')
    } finally {
      await client.$disconnect()
    }
  })
})
