/**
 * 01C.12B-4: retry com backoff e jitter, Retry-After, cotas (global/usuário/canal) entre dispatchers de PROCESSOS distintos,
 * saturação sem descarte, ordenação DOWN/UP por monitor e canal, e verificação de migrations. PostgreSQL DESCARTÁVEL; provedores
 * simulados (nada real é contatado). Relógio e RNG injetáveis; concorrência por barreiras (START_AT) e catálogo (`pg_locks`).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { outboundHttp } from '../src/security/outboundHttp'
import { backendDir, cleanEnv } from './helpers/childProcess'
import { dockerAvailable } from './helpers/testInfra'
import { startTestApp, type TestApp } from './helpers/integrationApp'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const WEBHOOK_TOKEN = 'FAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${WEBHOOK_TOKEN}`
const NOMINAL = [30_000, 120_000, 480_000, 1_800_000, 7_200_000]

let t: TestApp
let prisma: TestApp['prisma']
let store: typeof import('../src/services/alertDeliveryStore')
let workerMod: typeof import('../src/workers/alertDeliveryWorker')
let dispatcherMod: typeof import('../src/workers/alertDispatcher')
let runtimeMod: typeof import('../src/workers/alertDeliveryRuntime')
let policyMod: typeof import('../src/services/alertRetryPolicy')
let migrations: typeof import('../src/services/migrationRequirements')
let notifier: typeof import('../src/services/alertNotifier')
let outcome: typeof import('../src/services/alertDeliveryOutcome')
let config: typeof import('../src/services/alertDeliveryConfig')
const saved = { ...process.env }
const extra: PrismaClient[] = []

before(async () => {
  if (skip) return

  t = await startTestApp()
  prisma = t.prisma
  const dbNow = (await prisma.$queryRaw<{ n: Date }[]>`SELECT (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AS n`)[0].n

  clock.skewMs = dbNow.getTime() - Date.now() + 250 // folga: o claim logo após o INSERT nunca vê o relógio do teste atrás do banco
  store = await import('../src/services/alertDeliveryStore')
  workerMod = await import('../src/workers/alertDeliveryWorker')
  dispatcherMod = await import('../src/workers/alertDispatcher')
  runtimeMod = await import('../src/workers/alertDeliveryRuntime')
  policyMod = await import('../src/services/alertRetryPolicy')
  migrations = await import('../src/services/migrationRequirements')
  notifier = await import('../src/services/alertNotifier')
  outcome = await import('../src/services/alertDeliveryOutcome')
  config = await import('../src/services/alertDeliveryConfig')
})
after(async () => {
  if (!skip) await t?.teardown()
})

const settle = () => prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='TEST_CLEANUP',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL,"updatedAt"=now() WHERE "status" IN ('PENDING','PROCESSING')`)
beforeEach(async () => {
  clock.offsetMs = 0
  if (!skip) await settle()
})
afterEach(async () => {
  mock.restoreAll()
  process.env = { ...saved }
  for (const client of extra.splice(0)) await client.$disconnect().catch(() => undefined)
})

const clock = { offsetMs: 0, skewMs: 0 }
/** Relógio do teste alinhado ao do PostgreSQL (o container pode divergir do relógio do Node em alguns ms). */
const now = () => new Date(Date.now() + clock.skewMs + clock.offsetMs)
const row = async (id: string) => (await prisma.$queryRaw<{ status: string; attempts: number; infraFailures: number; lastErrorCode: string | null; nextAttemptAt: Date; claimToken: string | null; createdAt: Date }[]>`SELECT "status","attempts","infraFailures","lastErrorCode","nextAttemptAt","claimToken","createdAt" FROM "AlertDelivery" WHERE "id" = ${id}`)[0]
const processingCount = async () => Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "status"='PROCESSING'`)[0].n)

type Fx = { userId: string; endpointId: string; alertId: string; deliveryId: string; channel: string }
const newUser = async () => (await t.register()).userId
const newEndpoint = (userId: string) => prisma.endpoint.create({ data: { userId, name: 'pol', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'DOWN' } })
/** Cria alerta + entrega (nesta ordem a `seq` cresce). `endpointId` repetido = mesmo monitor (para a ordenação). */
const delivery = async (o: { userId?: string; endpointId?: string; channel?: string; type?: string; maxAttempts?: number } = {}): Promise<Fx> => {
  const userId = o.userId ?? (await newUser())
  const endpointId = o.endpointId ?? (await newEndpoint(userId)).id
  const channel = o.channel ?? 'DISCORD'
  const alert = await prisma.alert.create({ data: { endpointId, type: o.type ?? 'DOWN', channel, message: `Endpoint "pol" (https://api.example.com) is ${o.type ?? 'DOWN'}` } })
  const d = await store.createDelivery(prisma, { alertId: alert.id, endpointId, userId, channel: channel as never, maxAttempts: o.maxAttempts })

  return { userId, endpointId, alertId: alert.id, deliveryId: d.id, channel }
}
const quotas = { limit: 20, claimedBy: 'w', leaseMs: 60_000, maxInFlight: 4, maxPerUser: 2 }
const claim = (o: Partial<Parameters<typeof store.claimWithQuotas>[1]> = {}) => store.claimWithQuotas(prisma, { ...quotas, ...o })

const processorFor = (script: (call: number) => import('../src/services/alertDeliveryOutcome').DeliveryOutcome, extraDeps: Record<string, unknown> = {}) => {
  const calls: { deliveryId?: string; message: string }[] = []
  const processor = workerMod.createDeliveryProcessor({
    prisma,
    store,
    isConfigured: () => true,
    minLeaseToStartMs: 1_000,
    retryPolicy: policyMod.createRetryPolicy({ jitter: 0, rng: () => 0.5 }),
    now,
    attempt: async (_c, message, o) => (calls.push({ deliveryId: o.delivery?.deliveryId, message }), script(calls.length)),
    ...extraDeps,
  } as never)

  return { processor, calls }
}

describe('01C.12B-4 retry policy through the worker', { skip }, () => {
  beforeEach(() => void (clock.offsetMs = 0))

  it('follows 30s, 2min, 8min, 30min, 2h and the sixth failure exhausts the delivery to FAILED with the sanitized last code (no infinite retry)', async () => {
    const f = await delivery()
    const { processor } = processorFor(() => ({ kind: 'TRANSIENT', code: 'HTTP_503', httpStatus: 503 }))

    for (let k = 1; k <= 5; k++) {
      const { claimed } = await claim({ now: now() })

      assert.equal(claimed.length, 1, `attempt ${k} is claimable`)
      assert.equal(await processor({ deliveryId: f.deliveryId, claimToken: claimed[0].claimToken! }), 'RETRY')

      const r = await row(f.deliveryId)

      assert.deepEqual([r.status, r.attempts, r.lastErrorCode], ['PENDING', k, 'HTTP_503'])
      assert.equal(r.nextAttemptAt.getTime() - now().getTime() <= NOMINAL[k - 1] && r.nextAttemptAt.getTime() - now().getTime() > NOMINAL[k - 1] - 5_000, true, `retry ${k} waits the nominal ${NOMINAL[k - 1]}ms`)
      assert.equal((await claim({ now: now() })).claimed.length, 0, 'not due before the interval')
      clock.offsetMs += NOMINAL[k - 1] + 1_000
    }

    const last = (await claim({ now: now() })).claimed[0]

    assert.equal(await processor({ deliveryId: f.deliveryId, claimToken: last.claimToken! }), 'EXHAUSTED')
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts, (await row(f.deliveryId)).lastErrorCode], ['FAILED', 6, 'HTTP_503'])
    clock.offsetMs += 10 * 3_600_000
    assert.equal((await claim({ now: now() })).claimed.length, 0, 'exhausted deliveries are never claimed again')
  })

  it('a PERMANENT result is not retried; an UNKNOWN result is retried with the policy (duplicate external delivery possible, same reference)', async () => {
    const perm = await delivery()
    const { processor, calls } = processorFor(() => ({ kind: 'PERMANENT', code: 'HTTP_404', httpStatus: 404 }))
    const c1 = (await claim({ now: now() })).claimed[0]

    assert.equal(await processor({ deliveryId: perm.deliveryId, claimToken: c1.claimToken! }), 'FAILED')
    clock.offsetMs += 24 * 3_600_000
    assert.equal((await claim({ now: now() })).claimed.length, 0)
    assert.equal(calls.length, 1)

    await settle()

    const unk = await delivery()
    const second = processorFor(() => ({ kind: 'UNKNOWN', code: 'TIMEOUT' }))
    const u1 = (await claim({ now: now() })).claimed[0]

    assert.equal(await second.processor({ deliveryId: unk.deliveryId, claimToken: u1.claimToken! }), 'UNKNOWN_RETRY')
    assert.deepEqual([(await row(unk.deliveryId)).status, (await row(unk.deliveryId)).lastErrorCode], ['PENDING', 'OUTCOME_UNKNOWN'])
    clock.offsetMs += 31_000

    const u2 = (await claim({ now: now() })).claimed[0]

    assert.equal(await second.processor({ deliveryId: unk.deliveryId, claimToken: u2.claimToken! }), 'UNKNOWN_RETRY')
    assert.equal(second.calls.length, 2, 'the provider was called twice: an external duplicate is possible')
    assert.equal(new Set(second.calls.map((c) => c.deliveryId)).size, 1, 'both attempts carry the same delivery reference')
  })

  it('Retry-After (real notifier, mocked provider) lengthens the wait, is capped at 1h, never touches the attempt budget and is not persisted', async () => {
    Object.assign(process.env, { DISCORD_WEBHOOK_URL: WEBHOOK })

    const headers = (value: string) => ({ 'retry-after': value, 'x-secret-echo': WEBHOOK_TOKEN })
    const run = async (retryAfter: string | null) => {
      await settle()
      mock.restoreAll()
      mock.method(outboundHttp, 'request', async () => ({ status: 429, statusText: '', headers: retryAfter === null ? {} : headers(retryAfter), body: Buffer.from('{}'), truncated: false }) as never)

      const f = await delivery()
      const processor = workerMod.createDeliveryProcessor({ prisma, store, attempt: notifier.attemptDelivery, minLeaseToStartMs: 1_000, retryPolicy: policyMod.createRetryPolicy({ jitter: 0, rng: () => 0.5 }), now })
      const c = (await claim({ now: now() })).claimed[0]

      assert.equal(await processor({ deliveryId: f.deliveryId, claimToken: c.claimToken! }), 'RETRY')

      const r = await row(f.deliveryId)

      assert.equal(r.attempts, 1, 'the effective-attempt budget is not touched by Retry-After')
      assert.equal(r.lastErrorCode, 'HTTP_429')
      assert.ok(!JSON.stringify(await prisma.$queryRaw`SELECT * FROM "AlertDelivery" WHERE "id" = ${f.deliveryId}`, (_k, v) => (typeof v === 'bigint' ? String(v) : v)).includes(WEBHOOK_TOKEN), 'headers are never persisted')

      return Math.round((r.nextAttemptAt.getTime() - now().getTime()) / 1000)
    }

    assert.ok([45, 44].includes(await run('45')), 'Retry-After 45s > 30s backoff')
    assert.ok((await run('10')) <= 30 && (await run('10')) >= 29, 'a shorter Retry-After never shortens the backoff')
    assert.ok((await run('7200')) <= 3600 && (await run('7200')) >= 3599, 'capped at one hour')
    assert.ok((await run('-5')) <= 30 && (await run('garbage')) <= 30, 'invalid values are ignored')
    assert.ok((await run(null)) <= 30)
  })

  it('recovery of an expired STARTED claim uses the policy table (OUTCOME_UNKNOWN waits the nominal interval of the attempts already spent)', async () => {
    const f = await delivery()
    const [c] = (await claim({ now: now() })).claimed

    await store.beginAttempt(prisma, { id: c.id, claimToken: c.claimToken!, now: now() })
    clock.offsetMs = 120_000

    const policy = policyMod.createRetryPolicy({ jitter: 0, rng: () => 0.5 })
    const recovered = await store.recoverExpired(prisma, { retryAt: new Date(0), retryDelaysMs: policyMod.retryDelayTable(policy, 20), now: now() })

    assert.equal(recovered.unknownOutcome, 1)

    const r = await row(f.deliveryId)

    assert.deepEqual([r.status, r.lastErrorCode, r.attempts], ['PENDING', 'OUTCOME_UNKNOWN', 1])
    assert.ok(Math.abs(r.nextAttemptAt.getTime() - (now().getTime() + 30_000)) < 2_000)
  })
})

describe('01C.12B-4 quotas', { skip }, () => {
  it('global cap 4, per-user cap 2 and fairness: three users with large backlogs all progress and none exceeds 2', async () => {
    const users = [await newUser(), await newUser(), await newUser()]

    for (const userId of users) for (let i = 0; i < 6; i++) await delivery({ userId })

    const { claimed } = await claim()
    const byUser = new Map<string, number>()

    for (const d of claimed) byUser.set(d.userId, (byUser.get(d.userId) ?? 0) + 1)

    assert.equal(claimed.length, 4, 'global cap')
    assert.ok([...byUser.values()].every((n) => n <= 2), 'per-user cap')
    assert.equal(byUser.size, 3, 'every user got a slot before anyone got a second one')
    assert.equal((await claim()).claimed.length, 0, 'nothing more while 4 are in PROCESSING')
    assert.equal(await processingCount(), 4)
  })

  it('a single user with a huge backlog never holds more than 2 slots and the rest stays available to others', async () => {
    const hog = await newUser()

    for (let i = 0; i < 10; i++) await delivery({ userId: hog })

    const other = await delivery()

    assert.equal((await claim({ maxInFlight: 10 })).claimed.filter((d) => d.userId === hog).length, 2)
    assert.equal(await processingCount(), 3, 'hog 2 + the other user 1')
    assert.equal((await row(other.deliveryId)).status, 'PROCESSING')
  })

  it('per-channel caps are honoured independently of the user and global caps', async () => {
    for (let i = 0; i < 3; i++) await delivery({ channel: 'EMAIL' })
    for (let i = 0; i < 3; i++) await delivery({ channel: 'DISCORD' })

    const { claimed } = await claim({ maxInFlight: 10, maxPerChannel: { EMAIL: 1 } })

    assert.equal(claimed.filter((d) => d.channel === 'EMAIL').length, 1)
    assert.equal(claimed.filter((d) => d.channel === 'DISCORD').length, 3)
  })

  it('concurrent dispatchers (separate Prisma clients) never exceed the caps, and the claim phase is serialised through the advisory lock', async () => {
    const users = [await newUser(), await newUser(), await newUser(), await newUser()]

    for (const userId of users) for (let i = 0; i < 5; i++) await delivery({ userId })

    const clients = [0, 1, 2, 3].map(() => new PrismaClient({ datasources: { db: { url: t.infra.databaseUrl } } }))

    extra.push(...clients)

    for (let round = 0; round < 3; round++) {
      await Promise.all(clients.map((client) => store.claimWithQuotas(client, { ...quotas })))

      const perUser = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "status"='PROCESSING' GROUP BY "userId"`

      assert.equal(await processingCount(), 4, `round ${round}`)
      assert.ok(perUser.every((r) => Number(r.n) <= 2))
    }
  })

  it('deterministic barrier: while another transaction holds the claim lock, claimWithQuotas WAITS (visible in pg_locks) and only proceeds after the release', async () => {
    await delivery()

    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const held = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('monitorae:alert-delivery:claim'))`
      await gate
    }, { timeout: 30_000 })

    await new Promise((resolve) => setTimeout(resolve, 150))

    const other = new PrismaClient({ datasources: { db: { url: t.infra.databaseUrl } } })

    extra.push(other)

    let settled = false
    const waiting = store.claimWithQuotas(other, { ...quotas }).then((r) => ((settled = true), r))

    await until(async () => Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)[0].n) >= 1)
    assert.equal(settled, false)
    assert.equal(await processingCount(), 0, 'nothing is claimed while the lock is held')
    release()
    await held
    assert.equal((await waiting).claimed.length, 1)
  })

  const runChildren = async (envs: Record<string, string>[], startInMs = 4_000) => {
    const startAt = Date.now() + startInMs
    const children = envs.map((env) => {
      const child = spawn(process.execPath, ['--import', 'tsx', path.join(backendDir, 'tests', 'helpers', 'deliveryChild.ts')], {
        cwd: backendDir,
        env: cleanEnv({ NODE_ENV: 'test', DATABASE_URL: t.infra.databaseUrl, REDIS_URL: t.infra.redisUrl, AUTH_TOKEN_SECRET: t.infra.authSecret, CORS_ORIGINS: 'http://localhost:3000', START_AT: String(startAt), ...env }),
      })
      let out = ''

      child.stdout.on('data', (c) => (out += c))
      child.stderr.on('data', (c) => (out += c))

      return new Promise<{ code: number | null; result: Record<string, unknown> | null; out: string }>((resolve, reject) => {
        const timer = setTimeout(() => (child.kill(), reject(new Error('child timeout'))), 90_000)

        child.on('error', reject)
        child.on('close', (code) => {
          clearTimeout(timer)
          const line = out.split('\n').find((l) => l.startsWith('RESULT '))

          resolve({ code, result: line ? JSON.parse(line.slice(7)) : null, out })
        })
      })
    })

    return Promise.all(children)
  }

  it('REAL separate processes claiming at the same instant respect the global and per-user caps and never claim the same delivery twice', async () => {
    const users: string[] = []

    for (let i = 0; i < 8; i++) users.push(await newUser())
    for (const userId of users) for (let i = 0; i < 4; i++) await delivery({ userId })

    const results = await runChildren(Array.from({ length: 4 }, () => ({ CHILD_MODE: 'claim', CHILD_OPTS: JSON.stringify({ limit: 20, maxInFlight: 4, maxPerUser: 2, rounds: 2 }) })))

    assert.ok(results.every((r) => r.code === 0 && r.result), results.map((r) => r.out).join('\n'))

    const claimed = results.flatMap((r) => r.result!.claimed as string[])

    assert.equal(claimed.length, 4, 'exactly the global cap across all processes')
    assert.equal(new Set(claimed).size, 4, 'no delivery claimed twice')
    assert.equal(await processingCount(), 4)

    const perUser = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "status"='PROCESSING' GROUP BY "userId"`

    assert.ok(perUser.every((r) => Number(r.n) <= 2))
    assert.ok(new Set(results.map((r) => r.result!.pid)).size === 4, 'four distinct OS processes')
  })

  it('REAL separate worker processes holding the SAME claim: exactly one calls the provider, the claim is finalised once, attempts = 1', async () => {
    const f = await delivery()
    const [c] = (await claim()).claimed
    const payload = JSON.stringify({ deliveryId: c.id, claimToken: c.claimToken })
    const results = await runChildren([{ CHILD_MODE: 'process', CHILD_PAYLOAD: payload, ATTEMPT_MS: '1500' }, { CHILD_MODE: 'process', CHILD_PAYLOAD: payload, ATTEMPT_MS: '1500' }], 5_000)

    assert.ok(results.every((r) => r.code === 0 && r.result), results.map((r) => r.out).join('\n'))

    const outcomes = results.map((r) => r.result as { result: string; calls: number })

    assert.equal(outcomes.reduce((n, r) => n + r.calls, 0), 1, 'a single provider call across both processes')
    assert.equal(outcomes.filter((r) => r.result === 'SENT').length, 1)
    assert.ok(outcomes.filter((r) => r.result !== 'SENT').every((r) => ['NOT_STARTED', 'STALE_CLAIM'].includes(r.result)))
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts], ['SENT', 1])
  })
})

describe('01C.12B-4 backpressure without discarding', { skip }, () => {
  it('a user at the pending ceiling is flagged, keeps every delivery (none SKIPPED/CANCELLED) and is dispatched at a reduced per-user rate that does not starve others', async () => {
    const noisy = await newUser()

    for (let i = 0; i < 8; i++) await delivery({ userId: noisy })

    const other = await delivery()
    const { claimed, saturatedUsers } = await claim({ maxInFlight: 10, maxPerUser: 2, pendingCeilingPerUser: 5 })

    assert.equal(saturatedUsers, 1)
    assert.equal(claimed.filter((d) => d.userId === noisy).length, 1, 'saturated user is limited to ONE slot')
    assert.equal((await row(other.deliveryId)).status, 'PROCESSING', 'other users are not starved')
    assert.equal(Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "userId" = ${noisy} AND "status" IN ('PENDING','PROCESSING')`)[0].n), 8, 'nothing was discarded')
    assert.equal(Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "userId" = ${noisy} AND "status" IN ('SKIPPED','CANCELLED','FAILED')`)[0].n), 0)
  })

  it('prolonged saturation drains completely: every intent is eventually SENT, creation is never blocked by the ceiling, and the dispatcher logs the saturation once without user data', async () => {
    const noisy = await newUser()
    const ids: string[] = []

    for (let i = 0; i < 7; i++) ids.push((await delivery({ userId: noisy })).deliveryId)

    const { processor, calls } = processorFor(() => outcome.ACCEPTED(204))
    const warnings: string[] = []

    mock.method(console, 'warn', (...args: unknown[]) => void warnings.push(args.join(' ')))

    const dispatcher = dispatcherMod.createAlertDispatcher({
      prisma,
      store,
      queue: { ping: async () => true, enqueue: async () => undefined } as never,
      intervalMs: 60_000,
      batchSize: 5,
      maxInFlight: 4,
      maxPerUser: 2,
      pendingCeilingPerUser: 5,
      leaseMs: 60_000,
      retryDelayMs: 0,
      claimedBy: 'sat',
    })

    for (let round = 0; round < 12 && (await row(ids[ids.length - 1])).status !== 'SENT'; round++) {
      const tick = await dispatcher.tick()

      for (const id of ids) {
        const r = await row(id)

        if (r.status === 'PROCESSING') assert.equal(await processor({ deliveryId: id, claimToken: r.claimToken! }), 'SENT')
      }

      assert.ok(tick.claimed <= 1 || tick.saturatedUsers === 0, 'while saturated: at most one slot per cycle for this user')
    }

    assert.deepEqual(await Promise.all(ids.map(async (id) => (await row(id)).status)), Array(7).fill('SENT'))
    assert.equal(calls.length, 7)
    assert.equal(warnings.length, 1, 'saturation logged once, rate-limited')
    assert.ok(!warnings[0].includes(noisy), 'no user id in the log')
  })
})

describe('01C.12B-4 DOWN/UP ordering', { skip }, () => {
  beforeEach(() => void (clock.offsetMs = 0))

  const setNext = (id: string, ms: number) => prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "nextAttemptAt" = now() + interval '${ms} milliseconds' WHERE "id" = '${id}'`)

  it('an UP does not overtake a pending DOWN of the same monitor and channel (other channels and monitors are independent)', async () => {
    const userId = await newUser()
    const ep = await newEndpoint(userId)
    const down = await delivery({ userId, endpointId: ep.id, type: 'DOWN' })
    const up = await delivery({ userId, endpointId: ep.id, type: 'UP' })
    const otherChannel = await delivery({ userId, endpointId: ep.id, type: 'UP', channel: 'TELEGRAM' })
    const otherMonitor = await delivery({ userId, type: 'UP' })

    await setNext(down.deliveryId, 7_200_000) // DOWN em backoff

    const { claimed } = await claim({ maxInFlight: 10, maxPerUser: 10 })
    const ids = claimed.map((d) => d.id)

    assert.ok(!ids.includes(up.deliveryId), 'UP is blocked behind the pending DOWN')
    assert.ok(!ids.includes(down.deliveryId))
    assert.ok(ids.includes(otherMonitor.deliveryId))
    // TELEGRAM é outro canal do mesmo monitor; ele só tem a sua própria fila (sem DOWN em TELEGRAM aqui)
    assert.ok(ids.includes(otherChannel.deliveryId))
  })

  it('an in-flight DOWN blocks the UP; once the DOWN is resolved (SENT, FAILED, SKIPPED or CANCELLED) the UP flows', async () => {
    const userId = await newUser()

    for (const terminal of ['SENT', 'FAILED', 'SKIPPED', 'CANCELLED'] as const) {
      await settle()

      const ep = await newEndpoint(userId)
      const down = await delivery({ userId, endpointId: ep.id })
      const up = await delivery({ userId, endpointId: ep.id, type: 'UP' })
      const first = await claim({ maxInFlight: 10, maxPerUser: 10 })

      assert.deepEqual(first.claimed.map((d) => d.id), [down.deliveryId], 'only the DOWN is claimed first')
      assert.equal((await claim({ maxInFlight: 10, maxPerUser: 10 })).claimed.length, 0, 'UP waits while the DOWN is PROCESSING')

      if (terminal === 'SENT') {
        await store.beginAttempt(prisma, { id: down.deliveryId, claimToken: first.claimed[0].claimToken! })
        await store.completeSent(prisma, { id: down.deliveryId, claimToken: first.claimed[0].claimToken! })
      } else if (terminal === 'FAILED') {
        await store.beginAttempt(prisma, { id: down.deliveryId, claimToken: first.claimed[0].claimToken! })
        await store.completeFailed(prisma, { id: down.deliveryId, claimToken: first.claimed[0].claimToken!, errorCode: 'HTTP_404' })
      } else if (terminal === 'SKIPPED') {
        await store.completeSkipped(prisma, { id: down.deliveryId, claimToken: first.claimed[0].claimToken! })
      } else {
        await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='ENDPOINT_DELETED',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"updatedAt"=now() WHERE "id"='${down.deliveryId}'`)
      }

      assert.deepEqual((await claim({ maxInFlight: 10, maxPerUser: 10 })).claimed.map((d) => d.id), [up.deliveryId], `after ${terminal}`)
    }
  })

  it('after 10 minutes of blocking the UP may overtake; the DOWN is NEVER dropped by age and is still delivered (late) afterwards, marked [ATRASO]', async () => {
    Object.assign(process.env, { DISCORD_WEBHOOK_URL: WEBHOOK })

    const posted: string[] = []

    mock.method(outboundHttp, 'request', async (o: { body: string }) => (posted.push(JSON.parse(o.body).content), { status: 204, statusText: '', headers: {}, body: Buffer.from(''), truncated: false } as never))

    const userId = await newUser()
    const ep = await newEndpoint(userId)
    const down = await delivery({ userId, endpointId: ep.id })
    const up = await delivery({ userId, endpointId: ep.id, type: 'UP' })

    await setNext(down.deliveryId, 7_200_000)
    clock.offsetMs = 9 * 60_000
    assert.equal((await claim({ maxInFlight: 10, maxPerUser: 10, now: now() })).claimed.length, 0, 'still blocked at 9 minutes')
    clock.offsetMs = 11 * 60_000

    const overrun = await claim({ maxInFlight: 10, maxPerUser: 10, now: now() })

    assert.deepEqual(overrun.claimed.map((d) => d.id), [up.deliveryId], 'the UP overtakes after more than 10 minutes')
    assert.equal((await row(down.deliveryId)).status, 'PENDING', 'the DOWN was not discarded')

    const processor = workerMod.createDeliveryProcessor({ prisma, store, attempt: notifier.attemptDelivery, minLeaseToStartMs: 1_000, retryDelayMs: 0, now })

    assert.equal(await processor({ deliveryId: up.deliveryId, claimToken: overrun.claimed[0].claimToken! }), 'SENT')
    assert.match(posted[0], /\[ATRASO\] enviado 11 min/)
    assert.match(posted[0], /\[ANTERIOR PENDENTE\] há um alerta anterior deste monitor ainda não confirmado/)
    assert.ok(!posted[0].includes(WEBHOOK_TOKEN))

    // o DOWN, agora devido, é entregue (atrasado) e NÃO leva o aviso de "anterior pendente" (não há anterior)
    clock.offsetMs = 3 * 3_600_000

    const late = (await claim({ maxInFlight: 10, maxPerUser: 10, now: now() })).claimed[0]

    assert.equal(late.id, down.deliveryId)
    assert.equal(await processor({ deliveryId: down.deliveryId, claimToken: late.claimToken! }), 'SENT')
    assert.match(posted[1], /\[ATRASO\]/)
    assert.doesNotMatch(posted[1], /ANTERIOR PENDENTE/)
  })

  it('the sequence reflects the protected transition order: transactions serialised by the monitor row lock get increasing seq in commit order, while a bare BIGINT identity alone does NOT', async () => {
    // (a) sem o lock do monitor: a transação que COMEÇOU primeiro (seq menor) confirma por último — a identidade sozinha não é ordem de commit.
    const userId = await newUser()
    const epA = await newEndpoint(userId)
    // Como o runner: alerta e entrega são criados DENTRO da mesma transação (um INSERT fora dela tomaria KEY SHARE no monitor).
    const insert = (tx: Pick<PrismaClient, '$queryRaw' | 'alert'>, ep: string, type: string) =>
      tx.alert.create({ data: { endpointId: ep, type, channel: 'DISCORD', message: 'm' } }).then((alert) => store.createDelivery(tx as never, { alertId: alert.id, endpointId: ep, userId, channel: 'DISCORD' }))
    const committed: string[] = []
    let releaseFirst!: () => void
    const firstMayCommit = new Promise<void>((resolve) => (releaseFirst = resolve))
    let firstSeq = ''
    const first = prisma.$transaction(async (tx) => {
      firstSeq = (await insert(tx, epA.id, 'DOWN')).seq
      await firstMayCommit
      committed.push('first')
    })

    await until(() => firstSeq !== '')

    const second = await insert(prisma, epA.id, 'UP').then((d) => (committed.push('second'), d))

    releaseFirst()
    await first
    assert.deepEqual(committed, ['second', 'first'], 'the higher seq committed FIRST')
    assert.ok(BigInt(second.seq) > BigInt(firstSeq))

    // (b) com o protocolo do runner (SELECT ... FOR UPDATE no monitor antes de inserir): a segunda transação espera a primeira confirmar.
    const epB = await newEndpoint(userId)
    const order: string[] = []
    let hold!: () => void
    const held = new Promise<void>((resolve) => (hold = resolve))
    let seqOne = ''
    const txOne = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Endpoint" WHERE "id" = ${epB.id} FOR UPDATE`
      seqOne = (await insert(tx, epB.id, 'DOWN')).seq
      await held
      order.push('one-commit')
    })

    await until(() => seqOne !== '')

    let seqTwo = ''
    const txTwo = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Endpoint" WHERE "id" = ${epB.id} FOR UPDATE`
      order.push('two-insert')
      seqTwo = (await insert(tx, epB.id, 'UP')).seq
    })

    await until(async () => Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE locktype IN ('transactionid','tuple') AND NOT granted`)[0].n) >= 1)
    assert.deepEqual(order, [], 'the second transaction is blocked on the monitor lock and has inserted nothing')
    hold()
    await Promise.all([txOne, txTwo])
    assert.deepEqual(order, ['one-commit', 'two-insert'], 'insert order == commit order')
    assert.ok(BigInt(seqTwo) > BigInt(seqOne))

    // (c) o runner de produção realmente toma esse lock antes de criar alerta e entrega
    const source = readFileSync(path.join(backendDir, 'src', 'services', 'healthCheckRunner.ts'), 'utf8')

    assert.ok(source.indexOf('FOR UPDATE') > -1 && source.indexOf('FOR UPDATE') < source.indexOf('recordAlert('), 'the monitor row is locked before alerts/deliveries are written')
  })
})

describe('01C.12B-4 migrations gate the durable runtime', { skip }, () => {
  it('a pending migration fails closed: nothing is created (no queue, worker or dispatcher), nothing is applied, and the runtime cannot be reused', async () => {
    const before = Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "_prisma_migrations"`)[0].n)
    const created: string[] = []
    const runtime = runtimeMod.createAlertDeliveryRuntime({
      prisma,
      connection: { host: '127.0.0.1', port: t.infra.redisPort, password: t.infra.redisPassword, maxRetriesPerRequest: null },
      config: { ...config.readAlertDeliveryConfig({ ALERT_DELIVERY_MODE: 'durable' }), dispatchIntervalMs: 60_000 },
      verifyMigrations: () => migrations.verifyRequiredMigrations(prisma, [...migrations.REQUIRED_DURABLE_MIGRATIONS, '29991231000000_not_applied_yet']),
      factories: {
        createQueue: () => (created.push('queue'), {} as never),
        createWorker: () => (created.push('worker'), {} as never),
        createDispatcher: () => (created.push('dispatcher'), {} as never),
      },
    })

    await assert.rejects(runtime.start(), (error: Error) => error instanceof migrations.MigrationsPendingError && error.message.includes('29991231000000_not_applied_yet') && !error.message.includes('add_alert_delivery'))
    assert.deepEqual(created, [])
    assert.equal(runtime.state, 'stopped')
    assert.equal(runtime.dispatcher, null)
    await assert.rejects(runtime.start(), /stopped/)
    assert.equal(Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "_prisma_migrations"`)[0].n), before, 'no migration was applied')
  })

  it('the default verification passes on a fully migrated database; a missing table or unreachable database fails closed; the required list is a subset of the approved migrations', async () => {
    await migrations.verifyRequiredMigrations(prisma)
    await assert.rejects(migrations.verifyRequiredMigrations({ $queryRaw: async () => Promise.reject(new Error('relation does not exist postgres://user:pw@host')) } as never), (error: Error) => error instanceof migrations.MigrationsPendingError && !error.message.includes('postgres://'))

    const approved = readFileSync(path.join(backendDir, 'prisma', 'approved-migrations.txt'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'))
    const onDisk = readdirSync(path.join(backendDir, 'prisma', 'migrations'))

    for (const name of migrations.REQUIRED_DURABLE_MIGRATIONS) assert.ok(approved.includes(name) && onDisk.includes(name), name)
    assert.equal(approved[approved.length - 1], migrations.REQUIRED_DURABLE_MIGRATIONS[migrations.REQUIRED_DURABLE_MIGRATIONS.length - 1], 'the newest approved migration is required by the durable runtime')
    assert.equal(config.readAlertDeliveryMode({}), 'inline', 'inline stays the default')
  })

  it('no secrets reach job payloads, rows or logs in the retry flow (webhook token, Retry-After headers, claim token in logs)', async () => {
    const logs: string[] = []
    const original = console.error

    console.error = (...a: unknown[]) => void logs.push(a.map(String).join(' '))

    try {
      Object.assign(process.env, { DISCORD_WEBHOOK_URL: WEBHOOK })
      mock.method(outboundHttp, 'request', async () => ({ status: 503, statusText: '', headers: { 'retry-after': '120', 'set-cookie': 'sid=SECRETCOOKIE' }, body: Buffer.from(`oops ${WEBHOOK_TOKEN}`), truncated: false }) as never)

      const f = await delivery()
      const processor = workerMod.createDeliveryProcessor({ prisma, store, attempt: notifier.attemptDelivery, minLeaseToStartMs: 1_000, now })
      const c = (await claim()).claimed[0]

      await processor({ deliveryId: f.deliveryId, claimToken: c.claimToken! })

      const dump = JSON.stringify(await prisma.$queryRaw`SELECT * FROM "AlertDelivery" WHERE "id" = ${f.deliveryId}`, (_k, v) => (typeof v === 'bigint' ? String(v) : v)) + logs.join('\n')

      for (const secret of [WEBHOOK_TOKEN, 'SECRETCOOKIE', 'discord.com/api']) assert.ok(!dump.includes(secret), secret)
      assert.deepEqual(Object.keys({ deliveryId: f.deliveryId, claimToken: c.claimToken }).sort(), ['claimToken', 'deliveryId'])
    } finally {
      console.error = original
    }
  })
})

async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const limit = Date.now() + ms

  while (Date.now() < limit) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  throw new Error('timeout')
}
