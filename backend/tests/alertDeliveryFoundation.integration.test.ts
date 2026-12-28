/**
 * Fundação da entrega durável (01C.12B-1) com Postgres e Redis DESCARTÁVEIS: migration aditiva sobre banco na versão
 * anterior, integridade referencial, constraints, máquina de estados e as primitivas de claim/início/finalização.
 * Concorrência por BARREIRAS determinísticas (transações abertas seguradas por portões), sem sleeps. Nada contata
 * provedor, nada ativa dispatcher ou worker; o runner de produção segue entregando inline (ARC-05).
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { Queue } from 'bullmq'
import { outboundHttp } from '../src/security/outboundHttp'
import { backendDir, cleanEnv } from './helpers/childProcess'
import { assertDisposableDatabase } from './helpers/isolation'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/FAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const PRISMA_CLI = require.resolve('prisma/build/index.js')

type Gate = { promise: Promise<void>; release: () => void }
const gate = (): Gate => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))

  return { promise, release }
}

let t: TestApp
let prisma: TestApp['prisma']
// Importado DEPOIS de startTestApp: o módulo carrega src/lib/prisma, que cria o cliente no import (ver isolation.ts).
let store: typeof import('../src/services/alertDeliveryStore')
const saved = { ...process.env }

before(async () => {
  if (skip) return

  t = await startTestApp()
  prisma = t.prisma
  store = await import('../src/services/alertDeliveryStore')
  assert.equal(process.env.DATABASE_URL, t.infra.databaseUrl, 'the Prisma client must be configured with the disposable database')
})
after(async () => {
  if (!skip) await t?.teardown()
})
afterEach(async () => {
  mock.restoreAll()
  process.env = { ...saved }
  await prisma?.$executeRawUnsafe('DROP TRIGGER IF EXISTS audit_fail_t ON "Alert"')
})

const run = (args: string[], env: Record<string, string>, cwd = backendDir) =>
  new Promise<{ code: number | null; out: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [PRISMA_CLI, ...args], { cwd, env: cleanEnv(env) })
    let out = ''

    child.stdout.on('data', (chunk) => (out += chunk))
    child.stderr.on('data', (chunk) => (out += chunk))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, out }))
  })

type Fixture = { userId: string; endpointId: string; alertId: string; channel: 'DISCORD' | 'EMAIL' | 'TELEGRAM' }
const fixture = async (extra: { userId?: string; channel?: Fixture['channel'] } = {}): Promise<Fixture> => {
  const userId = extra.userId ?? (await t.register()).userId
  const endpoint = await prisma.endpoint.create({ data: { userId, name: 'delivery', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP' } })
  const channel = extra.channel ?? 'DISCORD'
  const alert = await prisma.alert.create({ data: { endpointId: endpoint.id, type: 'DOWN', channel, message: 'down' } })

  return { userId, endpointId: endpoint.id, alertId: alert.id, channel }
}
const pending = async (extra: Parameters<typeof fixture>[0] = {}, maxAttempts?: number) => {
  const f = await fixture(extra)
  const delivery = await store.createDelivery(prisma, { ...f, maxAttempts })

  return { ...f, delivery }
}
const claimOne = async (id: string, now?: Date) => {
  const rows = await store.claimDue(prisma, { limit: 1000, claimedBy: 'worker-a', leaseMs: 30_000, now })

  return rows.find((row) => row.id === id) ?? null
}
const row = async (id: string) => (await prisma.$queryRaw<{ status: string; attempts: number; infraFailures: number; claimToken: string | null; lastErrorCode: string | null; attemptStartedAt: Date | null }[]>`SELECT "status", "attempts", "infraFailures", "claimToken", "lastErrorCode", "attemptStartedAt" FROM "AlertDelivery" WHERE "id" = ${id}`)[0]
const minutes = (n: number) => new Date(Date.now() + n * 60_000)

/** Cada teste parte de uma fila limpa: entregas de testes anteriores viram CANCELLED (a recuperação e o claim são globais). */
const settleLeftovers = () =>
  prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status" = 'CANCELLED', "lastErrorCode" = 'TEST_CLEANUP', "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = now() WHERE "status" IN ('PENDING','PROCESSING')`)
const claimAll = () => store.claimDue(prisma, { limit: 1000, claimedBy: 'worker-a', leaseMs: 30_000 })

describe('01C.12B-1 migration (additive) on a database at the previous version', { skip }, () => {
  it('1: applying the new migration preserves every existing row, creates no delivery for historical alerts and sends nothing', async () => {
    const suffix = randomBytes(4).toString('hex')
    const legacyName = `monitorae_test_legacy_${suffix}`
    const legacyUrl = t.infra.databaseUrl.replace(/\/[^/]+$/, `/${legacyName}`)
    const work = mkdtempSync(path.join(os.tmpdir(), 'monitorae-mig-'))

    assertDisposableDatabase(legacyUrl)

    try {
      const created = spawnSync('docker', ['exec', t.infra.pgName, 'psql', '-U', 'testuser', '-d', 'postgres', '-c', `CREATE DATABASE ${legacyName}`], { encoding: 'utf8' })

      assert.equal(created.status, 0, created.stderr)

      // Versão ANTERIOR: só as migrations anteriores à 01C.12B-1, num diretório temporário (o banco de dev nunca é tocado).
      mkdirSync(path.join(work, 'prisma', 'migrations'), { recursive: true })
      cpSync(path.join(backendDir, 'prisma', 'schema.prisma'), path.join(work, 'prisma', 'schema.prisma'))
      for (const name of ['20260606000000_init', '20260606010000_add_user_password_hash']) cpSync(path.join(backendDir, 'prisma', 'migrations', name), path.join(work, 'prisma', 'migrations', name), { recursive: true })
      writeFileSync(path.join(work, 'prisma', 'migrations', 'migration_lock.toml'), 'provider = "postgresql"\n')
      assert.equal((await run(['migrate', 'deploy', '--schema', path.join(work, 'prisma', 'schema.prisma')], { DATABASE_URL: legacyUrl })).code, 0)

      const legacy = new PrismaClient({ datasources: { db: { url: legacyUrl } } })

      try {
        const user = await legacy.user.create({ data: { email: `legacy-${suffix}@example.test`, name: 'Legacy', slug: `legacy-${suffix}`, passwordHash: 'x' } })
        const endpoint = await legacy.endpoint.create({ data: { userId: user.id, name: 'old', url: 'https://api.example.com', expectedStatus: [200], interval: 60 } })

        await legacy.healthCheck.create({ data: { endpointId: endpoint.id, isUp: false, latency: 3 } })
        await legacy.incident.create({ data: { endpointId: endpoint.id } })
        await legacy.alert.create({ data: { endpointId: endpoint.id, type: 'DOWN', channel: 'DISCORD', message: 'old unsent', sent: false } })
        await legacy.alert.create({ data: { endpointId: endpoint.id, type: 'UP_AGAIN', channel: 'EMAIL', message: 'old sent', sent: true, sentAt: new Date() } })

        const snapshot = async () => {
          const out: Record<string, string> = {}

          for (const table of ['User', 'Endpoint', 'HealthCheck', 'Incident', 'Alert']) {
            out[table] = (await legacy.$queryRawUnsafe<{ h: string }[]>(`SELECT count(*)::text || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY "id")), '') AS h FROM "${table}" x`))[0].h
          }

          return out
        }
        const before = await snapshot()

        // Migration NOVA, aplicada pelo CLI sobre o banco descartável.
        assert.equal((await run(['migrate', 'deploy'], { DATABASE_URL: legacyUrl })).code, 0)
        assert.deepEqual(await snapshot(), before, 'an existing row changed')
        assert.equal((await legacy.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery"`)[0].n, 0n, 'a delivery was created for a historical alert')
        assert.equal((await legacy.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL`)[0].n, 5n) // init, password hash, alert delivery, endurecimento do trigger (01C.12B-1.2) e SKIPPED/NOT_CONFIGURED (01C.12B-3.1)

        // Nenhum registro legado é reivindicável nem reenviável.
        mock.method(outboundHttp, 'request', async () => assert.fail('a historical alert must never be re-sent'))
        assert.deepEqual(await store.claimDue(legacy, { limit: 100, claimedBy: 'w', leaseMs: 1000 }), [])
        assert.deepEqual(await store.recoverExpired(legacy, { retryAt: minutes(1) }), { unknownOutcome: 0, unstarted: 0, failed: 0 })
        assert.equal((await legacy.alert.findMany({ where: { sent: false } })).length, 1, 'the historical unsent alert must stay unsent')
      } finally {
        await legacy.$disconnect()
      }
    } finally {
      try {
        rmSync(work, { recursive: true, force: true })
      } catch {
        // Windows pode manter o diretório temporário bloqueado por um instante; é só lixo do SO, não afeta o resultado.
      }

      spawnSync('docker', ['exec', t.infra.pgName, 'psql', '-U', 'testuser', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS ${legacyName} WITH (FORCE)`], { encoding: 'utf8' })
    }
  })

  it('2: `prisma migrate diff` between the migrated disposable database and schema.prisma reports no drift (partial indexes, CHECKs and trigger do not diverge)', async () => {
    const result = await run(['migrate', 'diff', '--from-url', t.infra.databaseUrl, '--to-schema-datamodel', path.join(backendDir, 'prisma', 'schema.prisma'), '--exit-code'], {})

    assert.equal(result.code, 0, result.out)
  })

  it('3: a fresh database gets the objects the Prisma schema cannot express (partial indexes, trigger, constraints)', async () => {
    const indexes = (await prisma.$queryRaw<{ indexname: string }[]>`SELECT indexname FROM pg_indexes WHERE tablename = 'AlertDelivery'`).map((r) => r.indexname)

    assert.ok(indexes.includes('AlertDelivery_due_idx') && indexes.includes('AlertDelivery_claim_expiry_idx'))
    assert.equal((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'AlertDelivery_guard_trg'`)[0].n, 1n)
  })
})

describe('01C.12B-1 transactional creation and referential integrity', { skip }, () => {
  beforeEach(settleLeftovers)

  it('4: alert and deliveries are created in the SAME transaction; a rollback leaves no orphan intent', async () => {
    const f = await fixture()
    const alertsBefore = await prisma.alert.count({ where: { endpointId: f.endpointId } })

    process.env.ALERT_CHANNELS = 'DISCORD,TELEGRAM'
    process.env.DISCORD_WEBHOOK_URL = WEBHOOK
    delete process.env.TELEGRAM_BOT_TOKEN
    await assert.rejects(prisma.$transaction(async (tx) => {
      await store.createAlertWithDeliveries(tx, { endpointId: f.endpointId, type: 'DOWN', message: 'x' })
      throw new Error('simulated failure after creating the intent')
    }), /simulated failure/)
    assert.equal(await prisma.alert.count({ where: { endpointId: f.endpointId } }), alertsBefore)
    assert.equal(await prisma.alertDelivery.count({ where: { endpointId: f.endpointId } }), 0)

    const created = await prisma.$transaction((tx) => store.createAlertWithDeliveries(tx, { endpointId: f.endpointId, type: 'DOWN', message: 'x' }))

    assert.deepEqual(created.map((c) => [c.channel, c.status]), [['DISCORD', 'PENDING'], ['TELEGRAM', 'SKIPPED']])
    assert.equal(await prisma.alertDelivery.count({ where: { endpointId: f.endpointId } }), 2)

    const skipped = await prisma.alertDelivery.findFirstOrThrow({ where: { endpointId: f.endpointId, channel: 'TELEGRAM' } })

    assert.equal(skipped.lastErrorCode, 'CHANNEL_NOT_CONFIGURED')
  })

  it('5: invalid references are refused by the database: alert of another monitor, another channel, another user, duplicate delivery', async () => {
    const a = await fixture()
    const b = await fixture()

    // monitor do usuário B referenciado com o usuário A
    await assert.rejects(store.createDelivery(prisma, { alertId: b.alertId, endpointId: b.endpointId, userId: a.userId, channel: b.channel }), /foreign key|23503/i)
    // alerta de A com o monitor de B
    await assert.rejects(store.createDelivery(prisma, { alertId: a.alertId, endpointId: b.endpointId, userId: b.userId, channel: a.channel }), /foreign key|23503/i)
    // canal diferente do alerta
    await assert.rejects(store.createDelivery(prisma, { alertId: a.alertId, endpointId: a.endpointId, userId: a.userId, channel: 'EMAIL' }), /foreign key|23503/i)
    // canal fora dos autorizados
    await assert.rejects(store.createDelivery(prisma, { alertId: a.alertId, endpointId: a.endpointId, userId: a.userId, channel: 'SMS' as never }), /AlertDelivery_channel_chk|23514/)

    await store.createDelivery(prisma, a)
    await assert.rejects(store.createDelivery(prisma, a), /unique|23505/i) // idempotência: uma entrega por alerta e canal
  })

  it('6: deleting a monitor or a user leaves no orphan delivery or alert', async () => {
    const byEndpoint = await pending()
    const byUser = await pending()

    await prisma.endpoint.delete({ where: { id: byEndpoint.endpointId } })
    assert.equal(await prisma.alertDelivery.count({ where: { id: byEndpoint.delivery.id } }), 0)
    await prisma.user.delete({ where: { id: byUser.userId } })

    const orphans = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM "AlertDelivery" d LEFT JOIN "Alert" a ON a."id" = d."alertId" LEFT JOIN "Endpoint" e ON e."id" = d."endpointId" LEFT JOIN "User" u ON u."id" = d."userId"
      WHERE a."id" IS NULL OR e."id" IS NULL OR u."id" IS NULL`

    assert.equal(orphans[0].n, 0n)
    assert.equal(await prisma.alertDelivery.count({ where: { id: byUser.delivery.id } }), 0)
  })

  it('7: constraints refuse invalid states, negative counters and inconsistent claims', async () => {
    const insert = async (overrides: Record<string, unknown>) => {
      const f = await fixture()
      const cols: Record<string, unknown> = { id: randomBytes(8).toString('hex'), alertId: f.alertId, endpointId: f.endpointId, userId: f.userId, channel: f.channel, updatedAt: new Date(), ...overrides }
      const names = Object.keys(cols)

      return prisma.$executeRawUnsafe(`INSERT INTO "AlertDelivery" (${names.map((n) => `"${n}"`).join(',')}) VALUES (${names.map((_, i) => `$${i + 1}`).join(',')})`, ...Object.values(cols))
    }
    const bad: [string, Record<string, unknown>, RegExp][] = [
      ['unknown status', { status: 'BOGUS' }, /status_chk/],
      ['negative attempts', { attempts: -1 }, /counters_chk/],
      ['attempts above max', { attempts: 7 }, /counters_chk/],
      ['negative infra failures', { infraFailures: -1 }, /counters_chk/],
      ['maxAttempts zero', { maxAttempts: 0 }, /counters_chk/],
      ['PROCESSING without claim', { status: 'PROCESSING' }, /claim_chk/],
      ['claim on a PENDING row', { claimToken: 'x', claimedBy: 'w', claimExpiresAt: new Date() }, /claim_chk/],
      ['started attempt on PENDING', { attemptStartedAt: new Date() }, /started_chk/],
      ['SENT without sentAt', { status: 'SENT', attempts: 1 }, /sent_chk/],
      ['sentAt on PENDING', { sentAt: new Date() }, /sent_chk/],
      ['SENT without an attempt', { status: 'SENT', sentAt: new Date() }, /sent_chk/],
      ['FAILED without reason', { status: 'FAILED' }, /reason_chk/],
      ['free-text error code', { status: 'FAILED', lastErrorCode: 'https://hook?token=abc' }, /error_chk/],
      ['bad http status', { lastHttpStatus: 42 }, /error_chk/],
      ['channelRef not allowed yet', { channelRef: 'user-channel-1' }, /channelref_chk/],
    ]

    for (const [label, overrides, pattern] of bad) await assert.rejects(insert(overrides), pattern, label)
  })

  it('8: the transition guard refuses invalid transitions, terminal-state changes, counter decreases and identity changes', async () => {
    const update = (id: string, set: string) => prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET ${set} WHERE "id" = '${id}'`)
    const p = await pending()

    await assert.rejects(update(p.delivery.id, `"status" = 'SENT', "sentAt" = now(), "attempts" = 1`), /Invalid AlertDelivery transition/)
    await assert.rejects(update(p.delivery.id, `"status" = 'FAILED', "lastErrorCode" = 'X'`), /Invalid AlertDelivery transition/)
    await assert.rejects(update(p.delivery.id, `"userId" = '${p.userId}x'`), /identity is immutable|foreign key/i)
    await assert.rejects(update(p.delivery.id, `"channel" = 'EMAIL'`), /identity is immutable|foreign key/i)

    // terminais são imutáveis
    const claimed = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: claimed.id, claimToken: claimed.claimToken! })
    await assert.rejects(update(p.delivery.id, `"attempts" = 0`), /counters never decrease|started_chk/)
    assert.equal(await store.completeSent(prisma, { id: claimed.id, claimToken: claimed.claimToken! }), true)
    await assert.rejects(update(p.delivery.id, `"status" = 'PENDING', "sentAt" = NULL`), /terminal state is immutable/)
    await assert.rejects(update(p.delivery.id, `"lastErrorCode" = 'X'`), /terminal state is immutable/)
  })
})

describe('01C.12B-1 claim, exclusive right to start and CAS finalisation', { skip }, () => {
  beforeEach(settleLeftovers)

  it('9: two concurrent claims never reserve the same delivery (barrier: the first claim transaction is held open)', async () => {
    const ids: string[] = []

    for (let i = 0; i < 6; i += 1) ids.push((await pending()).delivery.id)

    const held = gate()
    const reserved = gate()
    let first: store.DeliveryRow[] = []
    const holder = prisma.$transaction(async (tx) => {
      first = await store.claimDue(tx, { limit: 3, claimedBy: 'dispatcher-1', leaseMs: 30_000 })
      reserved.release()
      await held.promise // a primeira reserva continua NÃO confirmada (locks seguros) enquanto a segunda roda
    }, { timeout: 30_000, maxWait: 30_000 })

    await reserved.promise

    const second = await store.claimDue(prisma, { limit: 100, claimedBy: 'dispatcher-2', leaseMs: 30_000 })

    held.release()
    await holder

    const mine = new Set(first.map((r) => r.id))
    const theirs = new Set(second.filter((r) => ids.includes(r.id)).map((r) => r.id))

    assert.equal(mine.size, 3)
    assert.ok([...mine].every((id) => !theirs.has(id)), 'a delivery was reserved by both dispatchers')
    assert.ok(ids.every((id) => mine.has(id) || theirs.has(id) || false) || mine.size + theirs.size >= 6)
    assert.equal(new Set([...first, ...second].map((r) => r.claimToken)).size, first.length + second.length, 'claim tokens must be unique per reservation')
  })

  it('10: two consumers holding the SAME claimToken: exactly one gets the right to start (barrier), attempts == 1', async () => {
    const p = await pending()
    const claim = (await claimOne(p.delivery.id))!
    const inside = gate()
    const commit = gate()
    let winner: store.DeliveryRow | null = null
    const first = prisma.$transaction(async (tx) => {
      winner = await store.beginAttempt(tx, { id: claim.id, claimToken: claim.claimToken! })
      inside.release()
      await commit.promise
    }, { timeout: 30_000, maxWait: 30_000 })

    await inside.promise

    const second = store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! }) // bloqueia no lock da linha

    commit.release()
    await first

    assert.notEqual(winner, null)
    assert.equal(await second, null, 'the second consumer got authorisation for the same attempt')
    assert.equal((await row(claim.id)).attempts, 1)

    // repetição sem barreira: 25 pares simultâneos, sempre um único vencedor
    for (let i = 0; i < 25; i += 1) {
      const q = await pending()
      const c = (await claimOne(q.delivery.id))!
      const results = await Promise.all([store.beginAttempt(prisma, { id: c.id, claimToken: c.claimToken! }), store.beginAttempt(prisma, { id: c.id, claimToken: c.claimToken! })])

      assert.equal(results.filter(Boolean).length, 1)
      assert.equal((await row(c.id)).attempts, 1)
    }
  })

  it('11: an old worker cannot finish after a newer claim (fencing by claimToken); the new owner finishes normally', async () => {
    const p = await pending()
    const old = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: old.id, claimToken: old.claimToken! })

    // o lease do worker antigo vence; outro ciclo recupera e reivindica de novo
    assert.deepEqual(await store.recoverExpired(prisma, { retryAt: new Date(Date.now() - 1000), now: minutes(5) }), { unknownOutcome: 1, unstarted: 0, failed: 0 })
    assert.equal((await row(old.id)).lastErrorCode, 'OUTCOME_UNKNOWN')

    const fresh = (await claimOne(old.id))!

    assert.notEqual(fresh.claimToken, old.claimToken)
    await store.beginAttempt(prisma, { id: fresh.id, claimToken: fresh.claimToken! })

    // respostas tardias do worker antigo
    assert.equal(await store.completeSent(prisma, { id: old.id, claimToken: old.claimToken! }), false)
    assert.equal(await store.completeRetry(prisma, { id: old.id, claimToken: old.claimToken!, errorCode: 'HTTP_500', retryAt: minutes(1) }), null)
    assert.equal(await store.completeFailed(prisma, { id: old.id, claimToken: old.claimToken!, errorCode: 'HTTP_404' }), null)
    assert.equal((await prisma.alert.findUniqueOrThrow({ where: { id: p.alertId } })).sent, false, 'a stale confirmation touched the Alert mirror')

    const current = await row(old.id)

    assert.deepEqual([current.status, current.claimToken, current.attempts], ['PROCESSING', fresh.claimToken, 2])
    assert.equal(await store.completeSent(prisma, { id: fresh.id, claimToken: fresh.claimToken! }), true)
  })

  it('12: an expired claim cannot start; recovery treats it as an INFRASTRUCTURE failure and does not spend a delivery attempt', async () => {
    const p = await pending()
    const claim = (await claimOne(p.delivery.id))!

    assert.equal(await store.ownsClaim(prisma, { id: claim.id, claimToken: claim.claimToken! }), true)
    assert.equal(await store.ownsClaim(prisma, { id: claim.id, claimToken: claim.claimToken!, now: minutes(5) }), false)
    assert.equal(await store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken!, now: minutes(5) }), null)
    assert.deepEqual(await store.recoverExpired(prisma, { retryAt: new Date(Date.now() - 1000), now: minutes(5) }), { unknownOutcome: 0, unstarted: 1, failed: 0 })

    const after = await row(claim.id)

    assert.deepEqual([after.status, after.attempts, after.infraFailures, after.lastErrorCode, after.claimToken], ['PENDING', 0, 1, 'CLAIM_EXPIRED', null])
  })

  it('13: failures BEFORE starting (e.g. the enqueue failed) never consume effective attempts and are capped (no infinite infrastructure retry)', async () => {
    const p = await pending()
    const past = new Date(Date.now() - 1000)

    for (let i = 1; i <= 3; i += 1) {
      const claim = (await claimOne(p.delivery.id))!
      const released = await store.releaseUnstarted(prisma, { id: claim.id, claimToken: claim.claimToken!, errorCode: 'ENQUEUE_FAILED', retryAt: past, maxInfraFailures: 3 })

      assert.equal(released?.infraFailures, i)
      assert.equal(released?.attempts, 0)
      assert.equal(released?.status, i < 3 ? 'PENDING' : 'FAILED')
    }

    const done = await row(p.delivery.id)

    assert.deepEqual([done.status, done.attempts, done.lastErrorCode], ['FAILED', 0, 'INFRA_EXHAUSTED'])
    assert.equal(await claimOne(p.delivery.id), null, 'a FAILED delivery must not be claimable')

    // depois do início o release é recusado (o resultado já não é "só infraestrutura")
    const q = await pending()
    const c = (await claimOne(q.delivery.id))!

    await store.beginAttempt(prisma, { id: c.id, claimToken: c.claimToken! })
    assert.equal(await store.releaseUnstarted(prisma, { id: c.id, claimToken: c.claimToken!, errorCode: 'ENQUEUE_FAILED', retryAt: past }), null)
  })

  it('14: effective attempts are counted only when the right to start is acquired; six attempts then FAILED; unknown outcomes count too', async () => {
    const p = await pending()
    const past = new Date(Date.now() - 1000)

    for (let n = 1; n <= 6; n += 1) {
      const claim = (await claimOne(p.delivery.id))!

      assert.equal((await row(p.delivery.id)).attempts, n - 1, 'reserving must not count an attempt')

      const started = await store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! })

      assert.equal(started?.attempts, n)

      if (n % 2 === 0) {
        // resultado desconhecido (crash depois do envio): a tentativa já estava contada
        await store.recoverExpired(prisma, { retryAt: past, now: minutes(5) })
      } else {
        const result = await store.completeRetry(prisma, { id: claim.id, claimToken: claim.claimToken!, errorCode: 'HTTP_503', httpStatus: 503, retryAt: past })

        assert.equal(result?.status, n === 6 ? 'FAILED' : 'PENDING')
      }
    }

    const final = await row(p.delivery.id)

    assert.deepEqual([final.status, final.attempts], ['FAILED', 6])
    assert.equal(await claimOne(p.delivery.id), null)
  })

  it('15: the Alert.sent/sentAt mirror is updated atomically with SENT (a failing mirror rolls the whole confirmation back)', async () => {
    const ok = await pending()
    const c1 = (await claimOne(ok.delivery.id))!

    await store.beginAttempt(prisma, { id: c1.id, claimToken: c1.claimToken! })
    assert.equal(await store.completeSent(prisma, { id: c1.id, claimToken: c1.claimToken! }), true)

    const mirrored = await prisma.alert.findUniqueOrThrow({ where: { id: ok.alertId } })
    const sent = await prisma.alertDelivery.findUniqueOrThrow({ where: { id: ok.delivery.id } })

    assert.deepEqual([mirrored.sent, sent.status, mirrored.sentAt !== null && sent.sentAt !== null], [true, 'SENT', true])

    const broken = await pending()
    const c2 = (await claimOne(broken.delivery.id))!

    await store.beginAttempt(prisma, { id: c2.id, claimToken: c2.claimToken! })
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION audit_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated mirror failure'; END $$ LANGUAGE plpgsql`)
    await prisma.$executeRawUnsafe('CREATE TRIGGER audit_fail_t BEFORE UPDATE ON "Alert" FOR EACH ROW EXECUTE FUNCTION audit_fail()')
    await assert.rejects(store.completeSent(prisma, { id: c2.id, claimToken: c2.claimToken! }), /simulated mirror failure/)
    assert.deepEqual([(await row(broken.delivery.id)).status, (await prisma.alert.findUniqueOrThrow({ where: { id: broken.alertId } })).sent], ['PROCESSING', false])
  })

  it('16: cancelling an endpoint cancels only UNSTARTED deliveries; started ones continue, SENT stays SENT, and an inactive monitor is never claimed', async () => {
    const f = await fixture()
    const mk = async (channel: 'DISCORD' | 'EMAIL' | 'TELEGRAM', type = 'DOWN') => {
      const alert = await prisma.alert.create({ data: { endpointId: f.endpointId, type, channel, message: 'x' } })

      return store.createDelivery(prisma, { alertId: alert.id, endpointId: f.endpointId, userId: f.userId, channel })
    }
    const pendingOnly = await mk('DISCORD', 'HIGH_LATENCY')
    const reservedOnly = await mk('EMAIL')
    const started = await mk('TELEGRAM')
    const sent = await mk('DISCORD', 'UP_AGAIN')
    const claimedAll = await claimAll() // a fila está limpa: só as entregas deste teste (inclui a criada em `fixture` não, pois ela não tem entrega)
    const claimOf = (id: string) => claimedAll.find((c) => c.id === id)!

    // `pendingOnly` volta a PENDING: reserva devolvida sem iniciar (infraestrutura)
    await store.releaseUnstarted(prisma, { id: pendingOnly.id, claimToken: claimOf(pendingOnly.id).claimToken!, errorCode: 'ENQUEUE_FAILED', retryAt: minutes(10) })
    await store.beginAttempt(prisma, { id: sent.id, claimToken: claimOf(sent.id).claimToken! })
    await store.completeSent(prisma, { id: sent.id, claimToken: claimOf(sent.id).claimToken! })
    await store.beginAttempt(prisma, { id: started.id, claimToken: claimOf(started.id).claimToken! })

    assert.deepEqual(await store.cancelUnstartedForEndpoint(prisma, { endpointId: f.endpointId }), { cancelled: 2, inFlight: 1 })
    assert.deepEqual([pendingOnly, reservedOnly, started, sent].map((d) => d.id), [pendingOnly.id, reservedOnly.id, started.id, sent.id])
    assert.deepEqual([(await row(pendingOnly.id)).status, (await row(reservedOnly.id)).status, (await row(started.id)).status, (await row(sent.id)).status], ['CANCELLED', 'CANCELLED', 'PROCESSING', 'SENT'])
    assert.equal(await store.beginAttempt(prisma, { id: reservedOnly.id, claimToken: claimOf(reservedOnly.id).claimToken! }), null, 'the right to start survived the cancellation')
    assert.equal(await store.completeSent(prisma, { id: started.id, claimToken: claimOf(started.id).claimToken! }), true, 'a started delivery must finish normally')

    const g = await pending()

    await prisma.endpoint.update({ where: { id: g.endpointId }, data: { isActive: false } })
    assert.equal(await claimOne(g.delivery.id), null, 'a deleted (inactive) monitor must not be claimed')
  })
})

describe('01C.12B-1 compatibility with the inline flow and BullMQ identifiers', { skip }, () => {
  beforeEach(settleLeftovers)

  it('17: the production runner still delivers inline and creates NO AlertDelivery: a single send, nothing for a future dispatcher (no double send)', async () => {
    const { userId } = await t.register()
    const endpoint = await prisma.endpoint.create({ data: { userId, name: 'inline', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP' } })
    const posts: string[] = []

    Object.assign(process.env, { ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })
    mock.method(outboundHttp, 'request', async (options: { url: string; body?: string }) => {
      if (options.url.includes('discord.com')) {
        posts.push(String(options.body))

        return { status: 204, statusText: '', headers: {}, body: Buffer.from(''), truncated: false }
      }

      return { status: 500, statusText: '', headers: {}, body: Buffer.from('x'), truncated: false }
    })

    const runner = await import('../src/services/healthCheckRunner')

    await runner.processEndpointHealthCheck(endpoint)

    assert.equal(posts.length, 1)
    assert.equal((await prisma.alert.findFirstOrThrow({ where: { endpointId: endpoint.id } })).sent, true)
    assert.equal(await prisma.alertDelivery.count({ where: { endpointId: endpoint.id } }), 0)
    assert.deepEqual(await store.claimDue(prisma, { limit: 1000, claimedBy: 'w', leaseMs: 1000 }).then((rows) => rows.filter((r) => r.endpointId === endpoint.id)), [])
  })

  it('18: historical-style alerts (sent=false, no delivery row) are never claimable or recoverable', async () => {
    const f = await fixture()

    assert.equal(await prisma.alertDelivery.count({ where: { alertId: f.alertId } }), 0)
    assert.equal((await store.claimDue(prisma, { limit: 1000, claimedBy: 'w', leaseMs: 1000 })).filter((r) => r.alertId === f.alertId).length, 0)
    assert.equal((await prisma.alert.findUniqueOrThrow({ where: { id: f.alertId } })).sent, false)
  })

  it('19: ARC-01: BullMQ 5.78 rejects ids with more than two ":" and merely tolerates the 3-part legacy form (deprecated); `delivery-<id>-<claimToken>` (ARC-10, 12B-3) is valid, deduplicates one claim and never collides across claims', async () => {
    const queue = new Queue(`arc01-${randomBytes(4).toString('hex')}`, { connection: { host: '127.0.0.1', port: t.infra.redisPort, password: t.infra.redisPassword } })

    try {
      const id = 'a1b2c3d4-0000-4000-8000-000000000001'

      const tokenA = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
      const tokenB = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

      assert.equal(store.deliveryJobId(id, tokenA), `delivery-${id}-${tokenA}`)
      assert.ok(!store.deliveryJobId(id, tokenA).includes(':'))
      assert.throws(() => store.deliveryJobId(id, 'bad:token'))
      await assert.rejects(queue.add('d', { deliveryId: id }, { jobId: `delivery:${id}:1:extra` }), /cannot contain :/)

      const first = await queue.add('d', { deliveryId: id }, { jobId: store.deliveryJobId(id, tokenA) })
      const again = await queue.add('d', { deliveryId: id }, { jobId: store.deliveryJobId(id, tokenA) })
      const next = await queue.add('d', { deliveryId: id }, { jobId: store.deliveryJobId(id, tokenB) })

      assert.equal(first.id, again.id)
      assert.equal(await queue.getJobCountByTypes('waiting', 'delayed'), 2, 'the same claim must be deduplicated, a new claim must be a new job')
      assert.notEqual(next.id, first.id)
    } finally {
      await queue.obliterate({ force: true }).catch(() => undefined)
      await queue.close()
    }
  })

  it('20: `seq` (BIGINT) is exposed as a string and JSON-serialisable; the raw BigInt would throw', async () => {
    const p = await pending()
    const raw = await prisma.$queryRaw<{ seq: bigint }[]>`SELECT "seq" FROM "AlertDelivery" WHERE "id" = ${p.delivery.id}`

    assert.equal(typeof p.delivery.seq, 'string')
    assert.doesNotThrow(() => JSON.stringify(p.delivery))
    assert.equal(typeof raw[0].seq, 'bigint')
    assert.throws(() => JSON.stringify(raw), /BigInt/)
  })
})

describe('01C.12B-1.1 audit: claim expiry, fencing and crash recovery', { skip }, () => {
  beforeEach(settleLeftovers)

  const alertSent = async (alertId: string) => (await prisma.alert.findUniqueOrThrow({ where: { id: alertId } })).sent
  const lateFinalisers = async (id: string, claimToken: string) => [
    await store.completeSent(prisma, { id, claimToken }),
    await store.completeRetry(prisma, { id, claimToken, errorCode: 'HTTP_500', retryAt: minutes(1) }),
    await store.completeFailed(prisma, { id, claimToken, errorCode: 'HTTP_404' }),
    await store.releaseUnstarted(prisma, { id, claimToken, errorCode: 'ENQUEUE_FAILED', retryAt: minutes(1) }),
    await store.beginAttempt(prisma, { id, claimToken }),
  ]

  it('21: claim expired BEFORE beginAttempt: cannot start; after recovery NO finaliser of the old token does anything, and a stale release cannot cancel the new owner reservation', async () => {
    const p = await pending()
    const old = (await claimOne(p.delivery.id))!

    assert.equal(await store.beginAttempt(prisma, { id: old.id, claimToken: old.claimToken!, now: minutes(5) }), null)
    await store.recoverExpired(prisma, { retryAt: new Date(Date.now() - 1000), now: minutes(5) })
    assert.deepEqual(await lateFinalisers(old.id, old.claimToken!), [false, null, null, null, null])

    const fresh = (await claimOne(old.id))!

    // o worker antigo tenta devolver a reserva NOVA: o token antigo não é dono dela
    assert.equal(await store.releaseUnstarted(prisma, { id: old.id, claimToken: old.claimToken!, errorCode: 'ENQUEUE_FAILED', retryAt: minutes(1) }), null)
    assert.deepEqual(await lateFinalisers(old.id, old.claimToken!), [false, null, null, null, null])

    const now = await row(old.id)

    assert.deepEqual([now.status, now.claimToken, now.attempts, now.infraFailures], ['PROCESSING', fresh.claimToken, 0, 1])
    assert.equal(await alertSent(p.alertId), false)
  })

  it('22: claim expired AFTER beginAttempt: OUTCOME_UNKNOWN is never read as delivered (no SENT, no sentAt, no Alert.sent) and a late confirmation of the recovered token is refused', async () => {
    const p = await pending()
    const claim = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! })
    assert.deepEqual(await store.recoverExpired(prisma, { retryAt: minutes(5), now: minutes(2) }), { unknownOutcome: 1, unstarted: 0, failed: 0 })

    const after = (await prisma.$queryRaw<{ status: string; sentAt: Date | null; lastErrorCode: string | null; attempts: number }[]>`SELECT "status", "sentAt", "lastErrorCode", "attempts" FROM "AlertDelivery" WHERE "id" = ${claim.id}`)[0]

    assert.deepEqual([after.status, after.sentAt, after.lastErrorCode, after.attempts], ['PENDING', null, 'OUTCOME_UNKNOWN', 1])
    assert.deepEqual(await lateFinalisers(claim.id, claim.claimToken!), [false, null, null, null, null])
    assert.equal(await alertSent(p.alertId), false)

    // esgotadas as tentativas, o desconhecido vira FAILED (nunca SENT) e o espelho continua falso
    const last = await pending({}, 1)
    const c = (await claimOne(last.delivery.id))!

    await store.beginAttempt(prisma, { id: c.id, claimToken: c.claimToken! })
    assert.deepEqual(await store.recoverExpired(prisma, { retryAt: minutes(5), now: minutes(2) }), { unknownOutcome: 0, unstarted: 0, failed: 1 })
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).lastErrorCode, await alertSent(last.alertId)], ['FAILED', 'OUTCOME_UNKNOWN', false])
  })

  it('23: a started claim whose lease expired but was NOT yet recovered may still confirm (avoids a resend)', async () => {
    const p = await pending()
    const claim = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! })
    // o relógio do banco já passou do lease, mas ninguém recuperou: o resultado confirmado é registrado
    assert.equal(await store.ownsClaim(prisma, { id: claim.id, claimToken: claim.claimToken!, now: minutes(5) }), false)
    assert.equal(await store.completeSent(prisma, { id: claim.id, claimToken: claim.claimToken!, now: minutes(5) }), true)
    assert.equal(await alertSent(p.alertId), true)
    assert.equal((await row(claim.id)).status, 'SENT')
  })

  it('24: recovery racing with a confirmation (barrier): the held confirmation wins and recovery skips the locked row; two concurrent recoveries recover each row once', async () => {
    const p = await pending()
    const claim = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! })

    const written = gate()
    const hold = gate()
    const holding = {
      $transaction: async <T>(fn: (tx: any) => Promise<T>): Promise<T> =>
        prisma.$transaction(async (tx) => {
          const result = await fn(tx)

          written.release()
          await hold.promise

          return result
        }),
    }
    const confirming = store.completeSent(holding as never, { id: claim.id, claimToken: claim.claimToken! })

    await written.promise
    // a transação de confirmação está aberta e segura a linha: a recuperação a PULA em vez de sobrescrever
    assert.deepEqual(await store.recoverExpired(prisma, { retryAt: minutes(5), now: minutes(5) }), { unknownOutcome: 0, unstarted: 0, failed: 0 })
    hold.release()
    assert.equal(await confirming, true)
    assert.deepEqual([(await row(claim.id)).status, await alertSent(p.alertId)], ['SENT', true])

    // duas recuperações simultâneas: cada claim vencido é recuperado uma única vez
    const q = await pending()
    const c = (await claimOne(q.delivery.id))!
    const results = await Promise.all([store.recoverExpired(prisma, { retryAt: minutes(5), now: minutes(5) }), store.recoverExpired(prisma, { retryAt: minutes(5), now: minutes(5) })])

    assert.equal(results.reduce((sum, r) => sum + r.unstarted, 0), 1)
    assert.deepEqual([(await row(c.id)).status, (await row(c.id)).infraFailures], ['PENDING', 1])
  })

  it('25: crash after beginAttempt then a new claim: full cycle keeps attempts honest (2), only the newest owner finishes, mirror only at the end', async () => {
    const p = await pending()
    const crashed = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: crashed.id, claimToken: crashed.claimToken! })
    await store.recoverExpired(prisma, { retryAt: new Date(Date.now() - 1000), now: minutes(5) })
    assert.equal(await alertSent(p.alertId), false)

    const fresh = (await claimOne(crashed.id))!

    assert.equal((await store.beginAttempt(prisma, { id: fresh.id, claimToken: fresh.claimToken! }))!.attempts, 2)
    assert.deepEqual(await lateFinalisers(crashed.id, crashed.claimToken!), [false, null, null, null, null])
    assert.equal(await store.completeSent(prisma, { id: fresh.id, claimToken: fresh.claimToken! }), true)
    assert.deepEqual([(await row(fresh.id)).status, await alertSent(p.alertId)], ['SENT', true])
  })

  it('26: deleting the monitor while an attempt is in flight cascades the row away; late finalisers return refusal (no throw, no resurrection of Alert.sent)', async () => {
    const p = await pending()
    const claim = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! })
    await prisma.endpoint.delete({ where: { id: p.endpointId } })
    assert.deepEqual(await lateFinalisers(claim.id, claim.claimToken!), [false, null, null, null, null])
    assert.equal(await prisma.alert.count({ where: { id: p.alertId } }), 0)
    assert.equal(await prisma.alertDelivery.count({ where: { id: claim.id } }), 0)
  })
  it('27: every legitimate transition still passes the hardened guard (begin, retry, unknown-outcome recovery, unstarted recovery, re-claim, confirmation) and terminals stay immutable', async () => {
    const p = await pending()
    const raw = (id: string, set: string) => prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET ${set} WHERE "id" = '${id}'`)

    // claim -> begin -> retry (tentativa efetiva 1)
    const first = (await claimOne(p.delivery.id))!

    assert.equal((await store.beginAttempt(prisma, { id: first.id, claimToken: first.claimToken! }))!.attempts, 1)
    assert.equal((await store.completeRetry(prisma, { id: first.id, claimToken: first.claimToken!, errorCode: 'HTTP_500', httpStatus: 500, retryAt: new Date(Date.now() - 1000) }))!.status, 'PENDING')

    // claim -> expira sem iniciar -> recuperação de infraestrutura (infraFailures 1, attempts continua 1)
    const second = (await claimOne(p.delivery.id))!

    await store.recoverExpired(prisma, { retryAt: new Date(Date.now() - 1000), now: minutes(5) })
    assert.deepEqual([(await row(p.delivery.id)).attempts, (await row(p.delivery.id)).infraFailures], [1, 1])
    assert.equal(await store.beginAttempt(prisma, { id: second.id, claimToken: second.claimToken! }), null, 'the recovered claim must not start')

    // novo claim -> início (attempts 2) -> claim vence -> resultado desconhecido
    const third = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: third.id, claimToken: third.claimToken! })
    await store.recoverExpired(prisma, { retryAt: new Date(Date.now() - 1000), now: minutes(5) })
    assert.deepEqual([(await row(p.delivery.id)).attempts, (await row(p.delivery.id)).infraFailures, (await row(p.delivery.id)).lastErrorCode], [2, 1, 'OUTCOME_UNKNOWN'])
    assert.equal(await store.completeSent(prisma, { id: third.id, claimToken: third.claimToken! }), false, 'a late confirmation of the recovered claim is refused')

    // claim novo -> devolução sem iniciar (infraFailures 2) -> claim -> início (attempts 3) -> SENT e espelho
    const fourth = (await claimOne(p.delivery.id))!

    await store.releaseUnstarted(prisma, { id: fourth.id, claimToken: fourth.claimToken!, errorCode: 'ENQUEUE_FAILED', retryAt: new Date(Date.now() - 1000) })

    const fifth = (await claimOne(p.delivery.id))!

    await store.beginAttempt(prisma, { id: fifth.id, claimToken: fifth.claimToken! })
    assert.equal(await store.completeSent(prisma, { id: fifth.id, claimToken: fifth.claimToken! }), true)

    const done = await prisma.alertDelivery.findUniqueOrThrow({ where: { id: p.delivery.id } })

    assert.deepEqual([done.status, done.attempts, done.infraFailures], ['SENT', 3, 2])
    assert.equal((await prisma.alert.findUniqueOrThrow({ where: { id: p.alertId } })).sent, true)
    await assert.rejects(raw(p.delivery.id, `"attempts" = "attempts" + 1`), /terminal state is immutable/)
    await assert.rejects(raw(p.delivery.id, `"maxAttempts" = 20`), /maxAttempts is immutable|terminal state/)
  })
})
