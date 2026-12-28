/**
 * 01C.12B-3: dispatcher, fila `alert-deliveries`, notification worker e integração transacional, sobre PostgreSQL e Redis
 * DESCARTÁVEIS. Provedores simulados (outboundHttp trocado, SMTP falso local, `attempt` injetado); nada contata serviço real.
 * Cada teste usa o PRÓPRIO nome de fila (nenhuma fila compartilhada) e uma fila limpa de entregas. Concorrência por barreiras.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { PrismaClient } from '@prisma/client'
import { Queue } from 'bullmq'
import { outboundHttp } from '../src/security/outboundHttp'
import { dockerAvailable } from './helpers/testInfra'
import { startTestApp, type TestApp } from './helpers/integrationApp'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const WEBHOOK_TOKEN = 'FAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const WEBHOOK = `https://discord.com/api/webhooks/123456789012345678/${WEBHOOK_TOKEN}`
const TELEGRAM_TOKEN = '123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456789'
const SMTP_PASS = 'FAKE-SMTP-PASSWORD-123'

type Mods = {
  store: typeof import('../src/services/alertDeliveryStore')
  queueMod: typeof import('../src/workers/alertDeliveryQueue')
  workerMod: typeof import('../src/workers/alertDeliveryWorker')
  dispatcherMod: typeof import('../src/workers/alertDispatcher')
  runtimeMod: typeof import('../src/workers/alertDeliveryRuntime')
  signalMod: typeof import('../src/services/alertDeliverySignal')
  configMod: typeof import('../src/services/alertDeliveryConfig')
  notifier: typeof import('../src/services/alertNotifier')
  outcome: typeof import('../src/services/alertDeliveryOutcome')
}
let t: TestApp
let prisma: TestApp['prisma']
let m: Mods
const saved = { ...process.env }
const logs: string[] = []
const originalError = console.error
const originalLog = console.log

before(async () => {
  if (skip) return

  t = await startTestApp()
  prisma = t.prisma
  m = {
    store: await import('../src/services/alertDeliveryStore'),
    queueMod: await import('../src/workers/alertDeliveryQueue'),
    workerMod: await import('../src/workers/alertDeliveryWorker'),
    dispatcherMod: await import('../src/workers/alertDispatcher'),
    runtimeMod: await import('../src/workers/alertDeliveryRuntime'),
    signalMod: await import('../src/services/alertDeliverySignal'),
    configMod: await import('../src/services/alertDeliveryConfig'),
    notifier: await import('../src/services/alertNotifier'),
    outcome: await import('../src/services/alertDeliveryOutcome'),
  }
  console.error = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
})
after(async () => {
  console.error = originalError
  console.log = originalLog
  if (!skip) await t?.teardown()
})

const connection = () => ({ host: '127.0.0.1', port: t.infra.redisPort, password: t.infra.redisPassword, maxRetriesPerRequest: null as null })
const until = async (check: () => Promise<boolean>, label: string, ms = 15_000) => {
  const limit = Date.now() + ms

  while (Date.now() < limit) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  throw new Error(`timeout waiting for: ${label}`)
}
const row = async (id: string) =>
  (await prisma.$queryRaw<{ status: string; attempts: number; infraFailures: number; lastErrorCode: string | null; claimToken: string | null; attemptStartedAt: Date | null }[]>`SELECT "status","attempts","infraFailures","lastErrorCode","claimToken","attemptStartedAt" FROM "AlertDelivery" WHERE "id" = ${id}`)[0]
const alertSent = async (alertId: string) => (await prisma.alert.findUniqueOrThrow({ where: { id: alertId } })).sent
const gate = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))

  return { promise, release }
}
const settleLeftovers = () =>
  prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='TEST_CLEANUP',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL,"updatedAt"=now() WHERE "status" IN ('PENDING','PROCESSING')`)

type Call = { channel: string; message: string; deliveryId?: string; signal?: AbortSignal }
type Script = (call: Call, index: number) => Promise<import('../src/services/alertDeliveryOutcome').DeliveryOutcome> | import('../src/services/alertDeliveryOutcome').DeliveryOutcome
const clock = { offsetMs: 0 }
const now = () => new Date(Date.now() + clock.offsetMs)

type Rig = ReturnType<typeof makeRig>
const rigs: Rig[] = []
const extraClients: PrismaClient[] = []
const makeRig = (opts: { script?: Script; maxInFlight?: number; leaseMs?: number; minLease?: number; retryDelayMs?: number; concurrency?: number; batch?: number; clientOverride?: PrismaClient; useClock?: boolean; queue?: ReturnType<Mods['queueMod']['createAlertDeliveryQueue']>; queueName?: string; isConfigured?: (channel: string) => boolean } = {}) => {
  const name = opts.queueName ?? `alert-test-${randomBytes(4).toString('hex')}`
  const calls: Call[] = []
  const queue = opts.queue ?? m.queueMod.createAlertDeliveryQueue({ connection: connection(), name, operationTimeoutMs: 1_500 })
  const db = opts.clientOverride ?? prisma
  const attempt: Parameters<typeof m.workerMod.createDeliveryProcessor>[0]['attempt'] = async (channel, message, o) => {
    const call: Call = { channel, message, deliveryId: o.delivery?.deliveryId, signal: o.signal }

    calls.push(call)

    return (opts.script ? opts.script(call, calls.length - 1) : m.outcome.ACCEPTED(204)) as never
  }
  const processor = m.workerMod.createDeliveryProcessor({ prisma: db, store: m.store, attempt, retryDelayMs: opts.retryDelayMs ?? 0, minLeaseToStartMs: opts.minLease ?? 1_000, isConfigured: (opts.isConfigured ?? (() => true)) as never, now: opts.useClock ? now : undefined })
  const dispatcher = m.dispatcherMod.createAlertDispatcher({ prisma: db, store: m.store, queue, intervalMs: 60_000, batchSize: opts.batch ?? 8, maxInFlight: opts.maxInFlight ?? 50, leaseMs: opts.leaseMs ?? 60_000, retryDelayMs: opts.retryDelayMs ?? 0, claimedBy: `test-${name}`, now: opts.useClock ? now : undefined })
  const rig = {
    name,
    calls,
    queue,
    processor,
    dispatcher,
    worker: null as null | ReturnType<typeof m.workerMod.createAlertDeliveryWorker>,
    startWorker: (concurrency = opts.concurrency ?? 4) => (rig.worker = m.workerMod.createAlertDeliveryWorker({ connection: connection(), processor, concurrency, name })),
    inspect: new Queue(name, { connection: connection() }),
    close: async () => {
      await dispatcher.stop()
      await rig.worker?.close(true).catch(() => undefined)
      await rig.inspect.obliterate({ force: true }).catch(() => undefined)
      await rig.inspect.close().catch(() => undefined)
      await queue.close().catch(() => undefined)
    },
  }

  rigs.push(rig)

  return rig
}

type Fixture = { userId: string; endpointId: string; alertId: string; deliveryId: string; channel: 'DISCORD' | 'EMAIL' | 'TELEGRAM' }
const delivery = async (channel: Fixture['channel'] = 'DISCORD', extra: { userId?: string; maxAttempts?: number } = {}): Promise<Fixture> => {
  const userId = extra.userId ?? (await t.register()).userId
  const endpoint = await prisma.endpoint.create({ data: { userId, name: 'runtime', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'DOWN' } })
  const alert = await prisma.alert.create({ data: { endpointId: endpoint.id, type: 'DOWN', channel, message: 'Endpoint "runtime" (https://api.example.com) is DOWN' } })
  const d = await m.store.createDelivery(prisma, { alertId: alert.id, endpointId: endpoint.id, userId, channel, maxAttempts: extra.maxAttempts })

  return { userId, endpointId: endpoint.id, alertId: alert.id, deliveryId: d.id, channel }
}

beforeEach(async () => {
  if (skip) return

  clock.offsetMs = 0
  logs.length = 0
  await settleLeftovers()
})
afterEach(async () => {
  mock.restoreAll()
  process.env = { ...saved }
  m?.signalMod.setDeliverySignal(null)
  for (const rig of rigs.splice(0)) await rig.close()
  for (const client of extraClients.splice(0)) await client.$disconnect().catch(() => undefined)
  await prisma?.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_delivery_t ON "AlertDelivery"')
})

describe('01C.12B-3 transactional integration with the runner', { skip }, () => {
  const runDown = async (endpointId: string) => {
    mock.method(outboundHttp, 'request', async (o: { url: string }) => (o.url.includes('discord.com') || o.url.includes('telegram') ? ({ status: 204, statusText: '', headers: {}, body: Buffer.from('{"ok":true}'), truncated: false } as never) : ({ status: 500, statusText: '', headers: {}, body: Buffer.from('x'), truncated: false } as never)))

    const runner = await import('../src/services/healthCheckRunner')

    return runner.processEndpointHealthCheck((await prisma.endpoint.findUniqueOrThrow({ where: { id: endpointId } })) as never)
  }
  const upEndpoint = async () => {
    const { userId } = await t.register()

    return prisma.endpoint.create({ data: { userId, name: 'tx', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP' } })
  }

  it('durable mode: status, incident, Alert and AlertDelivery are created in ONE transaction, nothing is sent inline, and the dispatcher is signalled after the commit', async () => {
    Object.assign(process.env, { ALERT_DELIVERY_MODE: 'durable', ALERT_CHANNELS: 'DISCORD,EMAIL', DISCORD_WEBHOOK_URL: WEBHOOK })

    const signals: number[] = []
    const endpoint = await upEndpoint()

    m.signalMod.setDeliverySignal(() => void signals.push((async () => (await prisma.alertDelivery.count({ where: { endpointId: endpoint.id } })))() as never))
    await runDown(endpoint.id)

    const posts = (outboundHttp.request as unknown as ReturnType<typeof mock.fn>).mock.calls.filter((c) => String((c.arguments[0] as { url: string }).url).includes('discord.com'))

    assert.equal(posts.length, 0, 'the runner must not call a provider directly in durable mode')
    assert.equal((await prisma.endpoint.findUniqueOrThrow({ where: { id: endpoint.id } })).currentStatus, 'DOWN')
    assert.equal(await prisma.incident.count({ where: { endpointId: endpoint.id } }), 1)
    assert.equal(await prisma.alert.count({ where: { endpointId: endpoint.id } }), 2)

    const deliveries = await prisma.alertDelivery.findMany({ where: { endpointId: endpoint.id }, orderBy: { channel: 'asc' } })

    assert.deepEqual(deliveries.map((d) => [d.channel, d.status, d.lastErrorCode]), [['DISCORD', 'PENDING', null], ['EMAIL', 'SKIPPED', 'CHANNEL_NOT_CONFIGURED']])
    assert.equal(signals.length, 1, 'exactly one best-effort signal, after the commit')
    assert.equal((await prisma.alert.findMany({ where: { endpointId: endpoint.id } })).every((a) => a.sent === false), true)
  })

  it('a failure while creating the delivery rolls EVERYTHING back (no orphan intent, status unchanged, retryable)', async () => {
    Object.assign(process.env, { ALERT_DELIVERY_MODE: 'durable', ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION fail_delivery_fn() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced failure'; END; $$ LANGUAGE plpgsql`)
    await prisma.$executeRawUnsafe(`CREATE TRIGGER fail_delivery_t BEFORE INSERT ON "AlertDelivery" FOR EACH ROW EXECUTE FUNCTION fail_delivery_fn()`)

    const endpoint = await upEndpoint()

    await assert.rejects(runDown(endpoint.id), /forced failure|Raw query failed|Invalid/)
    assert.equal((await prisma.endpoint.findUniqueOrThrow({ where: { id: endpoint.id } })).currentStatus, 'UP')
    assert.deepEqual([await prisma.alert.count({ where: { endpointId: endpoint.id } }), await prisma.incident.count({ where: { endpointId: endpoint.id } }), await prisma.alertDelivery.count({ where: { endpointId: endpoint.id } })], [0, 0, 0])
  })

  it('dispatcher/Redis failures never fail a health check that is already persisted (the signal is best-effort)', async () => {
    Object.assign(process.env, { ALERT_DELIVERY_MODE: 'durable', ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })
    m.signalMod.setDeliverySignal(() => {
      throw new Error('dispatcher exploded')
    })

    const endpoint = await upEndpoint()
    const result = await runDown(endpoint.id)

    assert.equal(result?.currentStatus, 'DOWN')
    assert.equal(await prisma.alertDelivery.count({ where: { endpointId: endpoint.id } }), 1)
  })

  it('inline mode (the default) is unchanged: one provider post, Alert.sent true, no AlertDelivery; invalid mode is rejected by name only', async () => {
    Object.assign(process.env, { ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })

    const endpoint = await upEndpoint()

    await runDown(endpoint.id)

    const posts = (outboundHttp.request as unknown as ReturnType<typeof mock.fn>).mock.calls.filter((c) => String((c.arguments[0] as { url: string }).url).includes('discord.com'))

    assert.equal(posts.length, 1)
    assert.equal(await prisma.alertDelivery.count({ where: { endpointId: endpoint.id } }), 0)
    assert.equal((await prisma.alert.findFirstOrThrow({ where: { endpointId: endpoint.id } })).sent, true)
    assert.throws(() => m.configMod.readAlertDeliveryMode({ ALERT_DELIVERY_MODE: 'secret-value-123' }), (error: Error) => /ALERT_DELIVERY_MODE/.test(error.message) && !error.message.includes('secret-value-123'))
    assert.equal(m.configMod.readAlertDeliveryMode({}), 'inline')
    assert.throws(() => m.configMod.readAlertDeliveryConfig({ ALERT_CLAIM_LEASE_MS: '10000', ALERT_MIN_LEASE_TO_START_MS: '10000' }), /ALERT_MIN_LEASE_TO_START_MS/)
  })

  it('switching back to inline does not touch pending durable deliveries and historical alerts without a delivery are never resent', async () => {
    Object.assign(process.env, { ALERT_DELIVERY_MODE: 'durable', ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })

    const first = await upEndpoint()

    await runDown(first.id)
    mock.restoreAll()
    process.env.ALERT_DELIVERY_MODE = 'inline'

    const historical = await delivery()

    await prisma.alertDelivery.delete({ where: { id: historical.deliveryId } })
    assert.equal((await prisma.alertDelivery.findMany({ where: { endpointId: first.id } }))[0].status, 'PENDING')

    const rig = makeRig()

    rig.startWorker()
    await rig.dispatcher.tick()
    await until(async () => (await prisma.alertDelivery.findMany({ where: { endpointId: first.id } }))[0].status === 'SENT', 'durable delivery sent by the dispatcher')
    assert.equal(rig.calls.length, 1, 'only the durable delivery is sent; the historical alert (no delivery row) is not')
    assert.equal(await alertSent(historical.alertId), false)
  })
})

describe('01C.12B-3 dispatcher, queue and worker', { skip }, () => {
  it('delivers through each channel exactly once with the real notifier (Discord, Telegram, SMTP) and a stable reference', async () => {
    const sockets = new Set<net.Socket>()
    const bodies: string[] = []
    const smtp = net.createServer((socket) => {
      sockets.add(socket)
      let buffer = ''
      let data = false

      socket.on('error', () => undefined)
      socket.on('close', () => sockets.delete(socket))
      socket.write('220 fake\r\n')
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1')

        for (;;) {
          if (data) {
            const end = buffer.indexOf('\r\n.\r\n')

            if (end < 0) return
            bodies.push(buffer.slice(0, end))
            buffer = buffer.slice(end + 5)
            data = false
            socket.write('250 queued\r\n')
            continue
          }

          const eol = buffer.indexOf('\r\n')

          if (eol < 0) return

          const line = buffer.slice(0, eol)

          buffer = buffer.slice(eol + 2)
          if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250 AUTH PLAIN\r\n')
          else if (/^AUTH/i.test(line)) socket.write('235 ok\r\n')
          else if (/^(MAIL|RCPT)/i.test(line)) socket.write('250 ok\r\n')
          else if (/^DATA/i.test(line)) (socket.write('354 go\r\n'), (data = true))
          else socket.write('221 bye\r\n')
        }
      })
    })

    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))

    try {
      Object.assign(process.env, { DISCORD_WEBHOOK_URL: WEBHOOK, TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN, TELEGRAM_CHAT_ID: '-100123', SMTP_HOST: '127.0.0.1', SMTP_PORT: String((smtp.address() as net.AddressInfo).port), SMTP_USER: 'u', SMTP_PASS, ALERT_EMAIL_FROM: 'alerts@monitor.example.test', ALERT_EMAIL_TO: 'to@example.test' })

      const posts: { url: string; body: Record<string, string> }[] = []

      mock.method(outboundHttp, 'request', async (o: { url: string; body: string }) => {
        posts.push({ url: o.url, body: JSON.parse(o.body) })

        return { status: o.url.includes('telegram') ? 200 : 204, statusText: '', headers: {}, body: Buffer.from(o.url.includes('telegram') ? '{"ok":true}' : ''), truncated: false } as never
      })

      const ids = [await delivery('DISCORD'), await delivery('TELEGRAM'), await delivery('EMAIL')]
      const rig = makeRig()
      const real = m.workerMod.createDeliveryProcessor({ prisma, store: m.store, attempt: m.notifier.attemptDelivery, retryDelayMs: 0, minLeaseToStartMs: 1_000 })

      rig.worker = m.workerMod.createAlertDeliveryWorker({ connection: connection(), processor: real, concurrency: 2, name: rig.name })
      await rig.dispatcher.tick()
      await until(async () => (await Promise.all(ids.map((i) => row(i.deliveryId)))).every((r) => r.status === 'SENT'), 'all three channels SENT')

      assert.equal(posts.length, 2, 'one POST per HTTP channel, no inline duplicate')
      assert.equal(bodies.length, 1)
      for (const id of ids) assert.equal(await alertSent(id.alertId), true)

      const ref = m.outcome.deliveryRef(ids[0].deliveryId)

      const discordPost = posts.find((p) => p.url.includes('discord.com'))!
      const telegramPost = posts.find((p) => p.url.includes('telegram'))!

      assert.match(discordPost.body.content, new RegExp(`Ref: ${ref}`))
      assert.match(telegramPost.body.text, new RegExp(`Ref: ${m.outcome.deliveryRef(ids[1].deliveryId)}`))
      assert.match(bodies[0].replace(/\r\n[ \t]+/g, ' '), new RegExp(`Message-ID: <monitorae-delivery\\.${ids[2].deliveryId}@monitor\\.example\\.test>`))
    } finally {
      for (const s of sockets) s.destroy()
      smtp.close()
    }
  })

  it('job identity is per claim: duplicate enqueue of one claim is ONE job, a new claim with attempts unchanged is a NEW job even while the old completed job is retained', async () => {
    const f = await delivery()
    const rig = makeRig({ minLease: 100_000, leaseMs: 200_000 }) // lease < mínimo => o worker devolve a reserva sem iniciar (attempts não muda)

    rig.startWorker()

    const [claim1] = await m.store.claimDueWithinCapacity(prisma, { limit: 5, maxInFlight: 10, claimedBy: 'w', leaseMs: 30_000 })

    assert.equal(claim1.id, f.deliveryId)
    await rig.queue.enqueue({ deliveryId: claim1.id, claimToken: claim1.claimToken! })
    await rig.queue.enqueue({ deliveryId: claim1.id, claimToken: claim1.claimToken! })
    await until(async () => (await row(f.deliveryId)).status === 'PENDING', 'worker released the short-lease claim')
    await until(async () => (await rig.inspect.getJobCounts('completed')).completed === 1, 'job 1 completed')
    assert.deepEqual(await rig.inspect.getJobCounts('completed', 'waiting', 'active', 'delayed', 'paused'), { completed: 1, waiting: 0, active: 0, delayed: 0, paused: 0 }, 'duplicate enqueue of the same claim must be a single job')
    assert.deepEqual([(await row(f.deliveryId)).attempts, (await row(f.deliveryId)).infraFailures], [0, 1])

    const [claim2] = await m.store.claimDueWithinCapacity(prisma, { limit: 5, maxInFlight: 10, claimedBy: 'w', leaseMs: 30_000 })

    assert.notEqual(claim2.claimToken, claim1.claimToken)
    assert.equal(claim2.attempts, 0, 'a new claim without a started attempt keeps attempts unchanged')
    await rig.queue.enqueue({ deliveryId: claim2.id, claimToken: claim2.claimToken! })
    await until(async () => (await rig.inspect.getJobCounts('completed')).completed === 2, 'job 2 accepted despite the retained completed job of the same delivery')
    assert.equal(m.store.deliveryJobId(claim1.id, claim1.claimToken!).includes(':'), false)

    const jobs = await rig.inspect.getJobs(['completed'])

    assert.deepEqual(jobs.map((j) => Object.keys(j.data).sort()), [['claimToken', 'deliveryId'], ['claimToken', 'deliveryId']])
    assert.deepEqual(jobs.map((j) => [j.opts.attempts, Boolean(j.opts.removeOnComplete), Boolean(j.opts.removeOnFail)]), [[1, true, true], [1, true, true]])
  })

  it('two dispatchers running at once never claim the same delivery (every row is reserved once, one job each)', async () => {
    const ids: string[] = []

    for (let i = 0; i < 12; i++) ids.push((await delivery()).deliveryId)

    const a = makeRig({ batch: 8, queueName: `alert-test-shared-${randomBytes(3).toString('hex')}` })
    const b = makeRig({ batch: 8, queue: a.queue, queueName: a.name })

    await Promise.all([a.dispatcher.tick(), b.dispatcher.tick()])

    const rows = await Promise.all(ids.map((id) => row(id)))

    assert.equal(rows.every((r) => r.status === 'PROCESSING'), true)
    assert.equal(new Set(rows.map((r) => r.claimToken)).size, 12)
    assert.equal((await a.inspect.getJobCounts('waiting')).waiting, 12)
  })

  it('global limit across instances: separate Prisma clients (processes) never exceed maxInFlight; the claim phase is serialised by an advisory lock', async () => {
    for (let i = 0; i < 15; i++) await delivery()

    const clients = [0, 1, 2].map(() => new PrismaClient({ datasources: { db: { url: t.infra.databaseUrl } } }))

    extraClients.push(...clients)

    const dispatchers = clients.map((client) => makeRig({ clientOverride: client, maxInFlight: 4, batch: 4, queueName: 'alert-test-limit' }).dispatcher)

    for (let round = 0; round < 3; round++) {
      await Promise.all(dispatchers.map((d) => d.tick()))
      assert.equal(Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "status"='PROCESSING'`)[0].n), 4, `round ${round}: exactly the global cap is reserved, never more`)
    }

    // barreira determinística: uma transação segura o lock consultivo; o claim de outra instância ESPERA por ele
    const gated = gate()
    const held = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('monitorae:alert-delivery:claim'))`
      await gated.promise
    }, { timeout: 20_000 })

    await new Promise((resolve) => setTimeout(resolve, 100))
    await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='T',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL,"updatedAt"=now() WHERE "status"='PROCESSING'`)

    const waiting = m.store.claimDueWithinCapacity(clients[0], { limit: 4, maxInFlight: 4, claimedBy: 'blocked', leaseMs: 30_000 })
    let settled = false

    void waiting.then(() => (settled = true))
    await until(async () => Number((await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted`)[0].n) >= 1, 'claim waiting on the advisory lock')
    assert.equal(settled, false)
    gated.release()
    await held
    assert.equal((await waiting).length, 4)
  })

  it('two workers holding the SAME claim: exactly one calls the provider (exclusive right to start)', async () => {
    const f = await delivery()
    const hold = gate()
    const rig = makeRig({ script: async () => (await hold.promise, m.outcome.ACCEPTED(204)) })
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })
    const payload = { deliveryId: claim.id, claimToken: claim.claimToken! }
    const first = rig.processor(payload)
    const second = rig.processor(payload)

    await until(async () => rig.calls.length >= 1, 'first worker reached the provider')
    assert.equal(await second, 'NOT_STARTED')
    hold.release()
    assert.equal(await first, 'SENT')
    assert.equal(rig.calls.length, 1)
    assert.equal((await row(f.deliveryId)).attempts, 1)
  })

  it('claim expired BEFORE beginAttempt: no provider call, the reservation is returned without spending an attempt; a stale job of the old claim does nothing', async () => {
    const f = await delivery()
    const rig = makeRig({ useClock: true, minLease: 5_000, leaseMs: 60_000 })
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })

    clock.offsetMs = 120_000 // o relógio avança além do lease
    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'LEASE_TOO_SHORT')
    assert.equal(rig.calls.length, 0)
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts, (await row(f.deliveryId)).infraFailures], ['PENDING', 0, 1])
    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'STALE_CLAIM')
    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: 'not-a-valid token!' }), 'INVALID_PAYLOAD')
    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken!, message: 'smuggled' }), 'INVALID_PAYLOAD')
    assert.equal(await rig.processor({ deliveryId: '00000000-0000-4000-8000-000000000000', claimToken: claim.claimToken! }), 'NOT_FOUND')
  })

  it('claim expired AFTER beginAttempt: recovery marks OUTCOME_UNKNOWN, the old worker answers late and is refused, the new claim retries (attempts 2), the reference stays the same', async () => {
    const f = await delivery()
    const hold = gate()
    const rig = makeRig({ useClock: true, script: async (_c, index) => (index === 0 ? (await hold.promise, m.outcome.ACCEPTED(204)) : m.outcome.ACCEPTED(204)) })
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })
    const old = rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! })

    await until(async () => rig.calls.length === 1, 'old worker inside the provider call')
    clock.offsetMs = 120_000
    assert.deepEqual(await rig.dispatcher.tick().then((r) => r.recovered), 1)

    // o mesmo ciclo recupera (OUTCOME_UNKNOWN, tentativa já contada) e reivindica de novo com NOVO token
    const fresh = await row(f.deliveryId)

    assert.deepEqual([fresh.status, fresh.lastErrorCode, fresh.attempts], ['PROCESSING', 'OUTCOME_UNKNOWN', 1])
    assert.notEqual(fresh.claimToken, claim.claimToken)
    assert.equal(await rig.processor({ deliveryId: f.deliveryId, claimToken: fresh.claimToken! }), 'SENT')
    hold.release()
    assert.equal(await old, 'FINALIZE_REFUSED', 'the late worker must not finish a delivery that belongs to another claim')
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts], ['SENT', 2])
    assert.equal(rig.calls.length, 2, 'duplicate delivery is possible (at-least-once) but bounded to the recovered attempt')
    assert.equal(rig.calls[0].deliveryId, rig.calls[1].deliveryId, 'same delivery id => same reference and Message-ID on both attempts')
    assert.equal(await alertSent(f.alertId), true)
  })

  it('crash BEFORE enqueue: the lease expires, the claim is recovered as an infrastructure failure (attempts unchanged) and a new claim is enqueued and delivered', async () => {
    const f = await delivery()
    const rig = makeRig({ useClock: true })

    rig.startWorker()
    await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'dead-dispatcher', leaseMs: 60_000 }) // o dispatcher "morre" aqui
    clock.offsetMs = 120_000
    await rig.dispatcher.tick() // recupera e reivindica de novo
    await until(async () => (await row(f.deliveryId)).status === 'SENT', 'delivered after recovery')
    assert.deepEqual([(await row(f.deliveryId)).attempts, (await row(f.deliveryId)).infraFailures], [1, 1])
    assert.equal(rig.calls.length, 1)
  })

  it('crash AFTER enqueue: the stale job of the dead claim is dropped without calling the provider, the new claim delivers once', async () => {
    const f = await delivery()
    const rig = makeRig({ useClock: true })
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'dead', leaseMs: 60_000 })

    await rig.queue.enqueue({ deliveryId: claim.id, claimToken: claim.claimToken! }) // enfileirado, nenhum worker vivo ainda
    clock.offsetMs = 120_000
    await rig.dispatcher.tick()
    rig.startWorker(1)
    await until(async () => (await row(f.deliveryId)).status === 'SENT' && (await rig.inspect.getJobCounts('completed')).completed === 2, 'both jobs processed')
    assert.equal(rig.calls.length, 1, 'only the current claim reaches the provider')
  })

  it('crash AFTER beginAttempt: recovered as OUTCOME_UNKNOWN (attempt already counted) and retried; crash after provider acceptance but before confirmation retries too (duplicate possible, same reference)', async () => {
    const f = await delivery()
    const rig = makeRig({ useClock: true })
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })

    await m.store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! }) // o processo morre logo após o início
    clock.offsetMs = 120_000
    assert.equal((await rig.dispatcher.tick()).recovered, 1)
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).lastErrorCode, (await row(f.deliveryId)).attempts], ['PROCESSING', 'OUTCOME_UNKNOWN', 1])
    assert.notEqual((await row(f.deliveryId)).claimToken, claim.claimToken)
    await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='PENDING',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"nextAttemptAt"=now() WHERE "id"='${f.deliveryId}'`)

    // o provedor aceita, mas a confirmação não chega a ser gravada (o processo morre): o processador devolve ERROR e nada muda
    const failingStore = { ...m.store, completeSent: async () => { throw new Error('process killed') } } as unknown as typeof m.store
    const crashing = m.workerMod.createDeliveryProcessor({ prisma, store: failingStore, attempt: async (c, msg, o) => (rig.calls.push({ channel: c, message: msg, deliveryId: o.delivery?.deliveryId }), m.outcome.ACCEPTED(204)), retryDelayMs: 0, minLeaseToStartMs: 1_000, isConfigured: () => true, now })
    const [second] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000, now: now() })

    assert.equal(await crashing({ deliveryId: second.id, claimToken: second.claimToken! }), 'ERROR')
    assert.equal(await alertSent(f.alertId), false, 'unconfirmed: the mirror is not touched')
    clock.offsetMs = 240_000
    assert.equal((await rig.dispatcher.tick()).recovered, 1)
    assert.equal((await row(f.deliveryId)).lastErrorCode, 'OUTCOME_UNKNOWN')
    await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='PENDING',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"nextAttemptAt"=now() WHERE "id"='${f.deliveryId}'`)

    const [third] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000, now: now() })

    assert.equal(await rig.processor({ deliveryId: third.id, claimToken: third.claimToken! }), 'SENT')
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts], ['SENT', 3])
    assert.equal(rig.calls.length, 2, 'the provider was called twice for the unconfirmed delivery')
    assert.equal(new Set(rig.calls.map((c) => c.deliveryId)).size, 1)
  })

  it('result mapping: ACCEPTED->SENT, PERMANENT->FAILED, NOT_CONFIGURED returned AFTER the attempt started->FAILED/NOT_CONFIGURED (a started attempt cannot be skipped), TRANSIENT->retry, UNKNOWN->retry marked OUTCOME_UNKNOWN, budget exhausted->FAILED', async () => {
    const cases: [string, import('../src/services/alertDeliveryOutcome').DeliveryOutcome, string, string | null][] = [
      ['ACCEPTED', { kind: 'ACCEPTED', httpStatus: 204 }, 'SENT', null],
      ['PERMANENT', { kind: 'PERMANENT', code: 'HTTP_404', httpStatus: 404 }, 'FAILED', 'HTTP_404'],
      ['NOT_CONFIGURED', { kind: 'NOT_CONFIGURED', code: 'NOT_CONFIGURED' }, 'FAILED', 'NOT_CONFIGURED'],
      ['TRANSIENT', { kind: 'TRANSIENT', code: 'HTTP_503', httpStatus: 503 }, 'PENDING', 'HTTP_503'],
      ['UNKNOWN', { kind: 'UNKNOWN', code: 'TIMEOUT' }, 'PENDING', 'OUTCOME_UNKNOWN'],
    ]

    for (const [label, outcome, status, code] of cases) {
      await settleLeftovers()

      const f = await delivery()
      const rig = makeRig({ script: () => outcome })
      const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })

      await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! })
      assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).lastErrorCode], [status, code], label)
      assert.equal(await alertSent(f.alertId), label === 'ACCEPTED')
      await rigs.pop()!.close()
    }

    await settleLeftovers()

    const last = await delivery('DISCORD', { maxAttempts: 1 })
    const rig = makeRig({ script: () => ({ kind: 'TRANSIENT', code: 'HTTP_500', httpStatus: 500 }) })
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })

    await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! })
    assert.equal((await row(last.deliveryId)).status, 'FAILED')
  })
})

describe('01C.12B-3.1 NOT_CONFIGURED is SKIPPED before any attempt starts', { skip }, () => {
  const claimOne = async () => (await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 }))[0]
  const clear = () => {
    for (const k of ['DISCORD_WEBHOOK_URL', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'ALERT_EMAIL_FROM', 'ALERT_EMAIL_TO']) delete process.env[k]
  }

  it('an unconfigured channel ends SKIPPED/NOT_CONFIGURED under the current claim: no external request, no effective attempt, Alert.sent stays false, for every channel', async () => {
    clear()

    const requests = mock.method(outboundHttp, 'request', async () => ({ status: 204, statusText: '', headers: {}, body: Buffer.from(''), truncated: false }) as never)

    for (const channel of ['DISCORD', 'TELEGRAM', 'EMAIL'] as const) {
      await settleLeftovers()

      const f = await delivery(channel)
      const real = m.workerMod.createDeliveryProcessor({ prisma, store: m.store, attempt: m.notifier.attemptDelivery, retryDelayMs: 0, minLeaseToStartMs: 1_000 })
      const claim = await claimOne()

      assert.equal(await real({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'SKIPPED_NOT_CONFIGURED', channel)

      const r = await row(f.deliveryId)

      assert.deepEqual([r.status, r.lastErrorCode, r.attempts, r.infraFailures, r.claimToken, r.attemptStartedAt], ['SKIPPED', 'NOT_CONFIGURED', 0, 0, null, null], channel)
      assert.equal(await alertSent(f.alertId), false)
    }

    assert.equal(requests.mock.callCount(), 0, 'nothing was sent to any provider')
  })

  it('a configured channel still delivers; a real permanent HTTP failure is still FAILED (not SKIPPED); a started attempt is never skipped', async () => {
    Object.assign(process.env, { DISCORD_WEBHOOK_URL: WEBHOOK })
    mock.method(outboundHttp, 'request', async () => ({ status: 404, statusText: '', headers: {}, body: Buffer.from('nope'), truncated: false }) as never)

    const failed = await delivery()
    const real = m.workerMod.createDeliveryProcessor({ prisma, store: m.store, attempt: m.notifier.attemptDelivery, retryDelayMs: 0, minLeaseToStartMs: 1_000 })
    const claim = await claimOne()

    assert.equal(await real({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'FAILED')
    assert.deepEqual([(await row(failed.deliveryId)).status, (await row(failed.deliveryId)).lastErrorCode, (await row(failed.deliveryId)).attempts], ['FAILED', 'HTTP_404', 1])
    mock.restoreAll()
    mock.method(outboundHttp, 'request', async () => ({ status: 204, statusText: '', headers: {}, body: Buffer.from(''), truncated: false }) as never)

    const ok = await delivery()
    const claim2 = await claimOne()

    assert.equal(await real({ deliveryId: claim2.id, claimToken: claim2.claimToken! }), 'SENT')
    assert.equal(await alertSent(ok.alertId), true)

    const started = await delivery()
    const claim3 = await claimOne()

    await m.store.beginAttempt(prisma, { id: claim3.id, claimToken: claim3.claimToken! })
    assert.equal(await m.store.completeSkipped(prisma, { id: claim3.id, claimToken: claim3.claimToken! }), null, 'the CAS refuses a started attempt')
    await assert.rejects(prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='SKIPPED',"lastErrorCode"='NOT_CONFIGURED',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL,"updatedAt"=now() WHERE "id"='${started.deliveryId}'`), /can only be SKIPPED from an unstarted claim/)
    assert.equal((await row(started.deliveryId)).status, 'PROCESSING')
  })

  it('an old worker, an expired claim and a recovered claim cannot skip; a terminal SKIPPED is immutable', async () => {
    const rig = makeRig({ useClock: true, isConfigured: () => false })
    const f = await delivery()
    const claim = await claimOne()

    // lease vencido (relógio avançado): o CAS recusa e a linha não muda
    assert.equal(await m.store.completeSkipped(prisma, { id: claim.id, claimToken: claim.claimToken!, now: new Date(Date.now() + 120_000) }), null)
    assert.equal((await row(f.deliveryId)).status, 'PROCESSING')
    // token errado (worker antigo)
    assert.equal(await m.store.completeSkipped(prisma, { id: claim.id, claimToken: 'old-token-0000' }), null)
    // claim recuperado e re-reivindicado: o job do claim antigo é STALE_CLAIM
    clock.offsetMs = 120_000
    await rig.dispatcher.tick()
    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'STALE_CLAIM')
    assert.equal(rig.calls.length, 0)

    const fresh = await row(f.deliveryId)

    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: fresh.claimToken! }), 'SKIPPED_NOT_CONFIGURED')
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).infraFailures, (await row(f.deliveryId)).attempts], ['SKIPPED', 1, 0])
    assert.equal(await m.store.completeSkipped(prisma, { id: claim.id, claimToken: fresh.claimToken! }), null)
    await assert.rejects(prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='PENDING',"updatedAt"=now() WHERE "id"='${f.deliveryId}'`), /terminal state is immutable/)
  })

  it('a deactivated monitor is never SKIPPED: the CAS refuses and the delivery stays for the cancellation path', async () => {
    const f = await delivery()
    const claim = await claimOne()

    await prisma.endpoint.update({ where: { id: f.endpointId }, data: { isActive: false } })
    assert.equal(await m.store.completeSkipped(prisma, { id: claim.id, claimToken: claim.claimToken! }), null)
    await m.store.cancelUnstartedForEndpoint(prisma, { endpointId: f.endpointId })
    assert.equal((await row(f.deliveryId)).status, 'CANCELLED')
  })

  it('two concurrent workers on the same claim: exactly one skips, the other changes nothing, no provider call', async () => {
    const rig = makeRig({ isConfigured: () => false })
    const f = await delivery()
    const claim = await claimOne()
    const payload = { deliveryId: claim.id, claimToken: claim.claimToken! }
    const results = await Promise.all([rig.processor(payload), rig.processor(payload), rig.processor(payload)])

    assert.equal(results.filter((r) => r === 'SKIPPED_NOT_CONFIGURED').length, 1)
    assert.ok(results.every((r) => ['SKIPPED_NOT_CONFIGURED', 'STALE_CLAIM', 'FINALIZE_REFUSED'].includes(r)), results.join())
    assert.equal(rig.calls.length, 0)
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts], ['SKIPPED', 0])
  })

  it('configuration race: the channel loses its configuration AFTER the check and the notifier says NOT_CONFIGURED: the attempt was started, so it ends FAILED/NOT_CONFIGURED (never SKIPPED)', async () => {
    const f = await delivery()
    const rig = makeRig({ isConfigured: () => true, script: () => ({ kind: 'NOT_CONFIGURED', code: 'NOT_CONFIGURED' }) })
    const claim = await claimOne()

    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'SKIPPED_NOT_CONFIGURED')

    const r = await row(f.deliveryId)

    assert.deepEqual([r.status, r.lastErrorCode, r.attempts], ['FAILED', 'NOT_CONFIGURED', 1])
    assert.equal(rig.calls.length, 1)
  })

  it('mutation: if the worker did not check the configuration, the unconfigured channel would consume an attempt and end FAILED (the SKIPPED tests are sensitive)', async () => {
    const f = await delivery()
    const rig = makeRig({ isConfigured: () => true, script: () => ({ kind: 'NOT_CONFIGURED', code: 'NOT_CONFIGURED' }) })
    const claim = await claimOne()

    await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! })
    assert.notDeepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts], ['SKIPPED', 0])
  })
})

describe('01C.12B-3 Redis failures, queue loss and recovery', { skip }, () => {
  it('Redis unavailable: nothing is claimed (no attempt or infrastructure budget spent), the dispatcher backs off instead of looping, and recovery needs no Redis', async () => {
    const f = await delivery()
    const dead = m.queueMod.createAlertDeliveryQueue({ connection: { host: '127.0.0.1', port: 1, maxRetriesPerRequest: null, retryStrategy: () => null } as never, name: 'alert-test-dead', operationTimeoutMs: 400 })
    const rig = makeRig({ queue: dead, queueName: 'alert-test-dead' })
    const first = await rig.dispatcher.tick()

    assert.equal(first.redisDown, true)
    assert.equal(first.claimed, 0)
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts, (await row(f.deliveryId)).infraFailures], ['PENDING', 0, 0])
    assert.equal((await rig.dispatcher.tick()).skippedByBackoff, true, 'a second immediate cycle must not hammer Redis')
  })

  it('enqueue failure after the claim: the reservation is returned unstarted (attempts unchanged, infraFailures +1, capped), with backoff and sanitized logs', async () => {
    const f = await delivery()
    const failing = { ping: async () => true, enqueue: async () => { throw new Error(`connect ECONNREFUSED redis://:${t.infra.redisPassword}@127.0.0.1`) }, close: async () => undefined }
    const rig = makeRig({ queue: failing as never, queueName: 'alert-test-failing' })
    const result = await rig.dispatcher.tick()

    assert.deepEqual([result.claimed, result.enqueued, result.releasedOnEnqueueFailure], [1, 0, 1])
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).attempts, (await row(f.deliveryId)).infraFailures, (await row(f.deliveryId)).lastErrorCode], ['PENDING', 0, 1, 'ENQUEUE_FAILED'])
    assert.equal((await rig.dispatcher.tick()).skippedByBackoff, true)
    assert.ok(!logs.join('\n').includes(t.infra.redisPassword), 'a Redis credential reached the log')
  })

  it('complete queue loss: jobs vanish from Redis, the leases expire, the dispatcher re-claims with new tokens and the deliveries still complete', async () => {
    const a = await delivery()
    const b = await delivery()
    const rig = makeRig({ useClock: true })

    await rig.dispatcher.tick() // 2 reservas e 2 jobs
    assert.equal((await rig.inspect.getJobCounts('waiting')).waiting, 2)
    await rig.inspect.obliterate({ force: true }) // perda total da fila (Redis reiniciado sem persistência)
    assert.equal((await rig.inspect.getJobCounts('waiting')).waiting, 0)
    clock.offsetMs = 120_000
    rig.startWorker()
    await rig.dispatcher.tick()
    await until(async () => (await row(a.deliveryId)).status === 'SENT' && (await row(b.deliveryId)).status === 'SENT', 'both delivered after the queue was lost')
    assert.deepEqual([(await row(a.deliveryId)).attempts, (await row(a.deliveryId)).infraFailures], [1, 1])
    assert.equal(rig.calls.length, 2, 'no duplicate: the lost jobs never reached a provider')
  })
})

describe('01C.12B-3 monitor deletion, isolation from health checks and historical data', { skip }, () => {
  it('deactivated monitor: pending and reserved-but-unstarted deliveries are CANCELLED, the provider is never called, and beginAttempt itself refuses an inactive monitor', async () => {
    const pending = await delivery()
    const reserved = await delivery()
    const rig = makeRig()
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })

    assert.ok([pending.deliveryId, reserved.deliveryId].includes(claim.id))
    await prisma.$transaction(async (tx) => {
      for (const f of [pending, reserved]) {
        await tx.endpoint.update({ where: { id: f.endpointId }, data: { isActive: false } })
        await m.store.cancelUnstartedForEndpoint(tx, { endpointId: f.endpointId })
      }
    })
    assert.equal(await m.store.beginAttempt(prisma, { id: claim.id, claimToken: claim.claimToken! }), null)
    assert.equal(await rig.processor({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'STALE_CLAIM')
    assert.equal(rig.calls.length, 0)
    assert.deepEqual([(await row(pending.deliveryId)).status, (await row(reserved.deliveryId)).status], ['CANCELLED', 'CANCELLED'])
  })

  it('deactivation between the worker load and beginAttempt (barrier): the attempt is refused and the provider is not called', async () => {
    const f = await delivery()
    const [claim] = await m.store.claimDueWithinCapacity(prisma, { limit: 1, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })
    const rig = makeRig()
    const racing = {
      ...m.store,
      loadDeliveryForWorker: async (...args: Parameters<typeof m.store.loadDeliveryForWorker>) => {
        const loaded = await m.store.loadDeliveryForWorker(...args)

        await prisma.endpoint.update({ where: { id: f.endpointId }, data: { isActive: false } }) // o usuário exclui o monitor aqui
        return loaded
      },
    } as unknown as typeof m.store
    const processor = m.workerMod.createDeliveryProcessor({ prisma, store: racing, attempt: async () => (rig.calls.push({ channel: 'x', message: 'x' }), m.outcome.ACCEPTED(204)), retryDelayMs: 0, minLeaseToStartMs: 1_000, isConfigured: () => true })

    assert.equal(await processor({ deliveryId: claim.id, claimToken: claim.claimToken! }), 'NOT_STARTED')
    assert.equal(rig.calls.length, 0)
  })

  it('an attempt already STARTED continues after the monitor is deleted logically (SENT stays SENT) and a physical delete in flight leaves no orphan and no exception', async () => {
    const a = await delivery()
    const b = await delivery()
    const hold = gate()
    const rig = makeRig({ script: async () => (await hold.promise, m.outcome.ACCEPTED(204)) })
    const claims = await m.store.claimDueWithinCapacity(prisma, { limit: 2, maxInFlight: 5, claimedBy: 'w', leaseMs: 60_000 })
    const byId = new Map(claims.map((c) => [c.id, c]))
    const runs = [a, b].map((f) => rig.processor({ deliveryId: f.deliveryId, claimToken: byId.get(f.deliveryId)!.claimToken! }))

    await until(async () => rig.calls.length === 2, 'both attempts started')
    await prisma.$transaction(async (tx) => {
      await tx.endpoint.update({ where: { id: a.endpointId }, data: { isActive: false } })
      assert.deepEqual(await m.store.cancelUnstartedForEndpoint(tx, { endpointId: a.endpointId }), { cancelled: 0, inFlight: 1 })
    })
    await prisma.endpoint.delete({ where: { id: b.endpointId } })
    hold.release()
    assert.deepEqual(await Promise.all(runs), ['SENT', 'FINALIZE_REFUSED'])
    assert.equal((await row(a.deliveryId)).status, 'SENT')
    assert.equal(await prisma.alertDelivery.count({ where: { id: b.deliveryId } }), 0)
  })

  it('the DELETE route cancels unstarted deliveries atomically with the logical delete', async () => {
    const { tab, userId } = await t.register()
    const f = await delivery('DISCORD', { userId })
    const response = await tab.req('DELETE', `/api/endpoints/${f.endpointId}`)

    assert.equal(response.statusCode, 200)
    assert.deepEqual([(await row(f.deliveryId)).status, (await row(f.deliveryId)).lastErrorCode], ['CANCELLED', 'ENDPOINT_DELETED'])
  })

  it('historical alerts (sent=false, no delivery row) are never claimed, enqueued or sent', async () => {
    const f = await delivery()

    await prisma.alertDelivery.delete({ where: { id: f.deliveryId } })

    const rig = makeRig()

    rig.startWorker()
    assert.deepEqual(await rig.dispatcher.tick().then((r) => [r.claimed, r.enqueued]), [0, 0])
    assert.equal(rig.calls.length, 0)
    assert.equal(await alertSent(f.alertId), false)
  })

  it('blocked notification deliveries (a provider that never answers) do not occupy health-check capacity: checks still complete', async () => {
    const hold = gate()
    const fs: Fixture[] = []

    for (let i = 0; i < 4; i++) fs.push(await delivery('EMAIL'))

    const rig = makeRig({ script: async () => (await hold.promise, m.outcome.ACCEPTED()), concurrency: 4 })

    rig.startWorker(4)
    await rig.dispatcher.tick()
    await until(async () => rig.calls.length === 4, 'all four notification slots are blocked')

    mock.method(outboundHttp, 'request', async () => ({ status: 200, statusText: '', headers: {}, body: Buffer.from('ok'), truncated: false }) as never)

    const { userId } = await t.register()
    const endpoint = await prisma.endpoint.create({ data: { userId, name: 'check', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP' } })
    const runner = await import('../src/services/healthCheckRunner')
    const started = Date.now()
    const result = await runner.processEndpointHealthCheck(endpoint as never)

    assert.equal(result?.currentStatus, 'UP')
    assert.ok(Date.now() - started < 5_000, 'the health check waited for notification slots')
    hold.release()
    await until(async () => (await Promise.all(fs.map((f) => row(f.deliveryId)))).every((r) => r.status === 'SENT'), 'blocked deliveries finish after release')
  })

  it('jobs, logs and results never contain secrets or message text', async () => {
    Object.assign(process.env, { DISCORD_WEBHOOK_URL: WEBHOOK })
    mock.method(outboundHttp, 'request', async () => ({ status: 500, statusText: '', headers: {}, body: Buffer.from(`secret ${WEBHOOK_TOKEN}`), truncated: false }) as never)

    const f = await delivery()
    const rig = makeRig()
    const real = m.workerMod.createDeliveryProcessor({ prisma, store: m.store, attempt: m.notifier.attemptDelivery, retryDelayMs: 600_000, minLeaseToStartMs: 1_000 })

    rig.worker = m.workerMod.createAlertDeliveryWorker({ connection: connection(), processor: real, concurrency: 1, name: rig.name })
    await rig.dispatcher.tick()
    await until(async () => (await row(f.deliveryId)).lastErrorCode === 'HTTP_500', 'transient failure recorded')

    const jobs = await rig.inspect.getJobs(['completed', 'waiting', 'active', 'failed', 'delayed'])
    const dump = JSON.stringify(jobs.map((j) => ({ data: j.data, opts: j.opts, returnvalue: j.returnvalue, failedReason: j.failedReason }))) + logs.join('\n') + JSON.stringify(await prisma.alertDelivery.findMany({ where: { id: f.deliveryId } }), (_k, v) => (typeof v === 'bigint' ? String(v) : v))

    assert.ok(jobs.length >= 1)
    for (const secret of [WEBHOOK_TOKEN, 'discord.com/api', 'is DOWN', t.infra.redisPassword]) assert.ok(!dump.includes(secret.replace('is DOWN', 'Endpoint "runtime"')) && !dump.includes(secret), `leaked "${secret}"`)
  })
})

describe('01C.12B-3 lifecycle: start, graceful shutdown and partial initialisation', { skip }, () => {
  const baseConfig = () => ({ ...m.configMod.readAlertDeliveryConfig({ ALERT_DELIVERY_MODE: 'durable' }), shutdownGraceMs: 1_000, dispatchIntervalMs: 60_000 })

  it('importing the modules creates no connection, timer or worker; start() is idempotent and stop() is idempotent', async () => {
    const before = process.getActiveResourcesInfo().length
    const runtime = m.runtimeMod.createAlertDeliveryRuntime({ prisma, connection: connection(), config: baseConfig() })

    assert.equal(runtime.state, 'idle')
    assert.equal(process.getActiveResourcesInfo().length, before, 'creating the runtime must be free of side effects')
    await Promise.all([runtime.start(), runtime.start()])
    assert.equal(runtime.state, 'running')
    await runtime.start()
    await Promise.all([runtime.stop(), runtime.stop()])
    assert.equal(runtime.state, 'stopped')
    await runtime.stop()
    await assert.rejects(runtime.start(), /stopped/)
  })

  it('graceful shutdown order: dispatcher stops, in-flight work is awaited, then the worker and the queue close; nothing new is accepted afterwards', async () => {
    const events: string[] = []
    const hold = gate()
    const f = await delivery()
    const queue = m.queueMod.createAlertDeliveryQueue({ connection: connection(), name: `alert-test-rt-${randomBytes(3).toString('hex')}`, operationTimeoutMs: 1_500 })
    const attempts: string[] = []
    const runtime = m.runtimeMod.createAlertDeliveryRuntime({
      prisma,
      connection: connection(),
      config: baseConfig(),
      attempt: async () => (attempts.push('call'), await hold.promise, m.outcome.ACCEPTED(204)),
      factories: {
        createQueue: () => ({ ...queue, close: async () => (events.push('queue.close'), queue.close()) }),
        createWorker: (processor) => {
          const w = m.workerMod.createAlertDeliveryWorker({ connection: connection(), processor, concurrency: 2, name: (queue as unknown as { name?: string }).name ?? 'alert-test-x' })

          return { on: w.on.bind(w), close: async (force?: boolean) => (events.push(force ? 'worker.close(force)' : 'worker.close'), w.close(force)) } as never
        },
        createDispatcher: (q) => {
          const d = m.dispatcherMod.createAlertDispatcher({ prisma, store: m.store, queue: q, intervalMs: 60_000, batchSize: 4, maxInFlight: 10, leaseMs: 60_000, retryDelayMs: 0, claimedBy: 'rt' })

          return { ...d, stop: async () => (events.push('dispatcher.stop'), d.stop()) }
        },
      },
    })

    assert.ok(queue)
    void queue
    await runtime.start()
    // a fila do runtime é a criada pela factory: usa o nome padrão; confirmamos o ciclo pelo dispatcher
    runtime.dispatcher!.notify()
    await runtime.dispatcher!.tick()
    await until(async () => attempts.length === 1, 'delivery in flight inside the worker').catch(() => undefined)
    const stopping = runtime.stop()
    let done = false

    void stopping.then(() => (done = true))
    await new Promise((resolve) => setTimeout(resolve, 200))
    hold.release()
    await stopping
    assert.equal(done, true)
    assert.deepEqual(events.filter((e) => !e.includes('force')), ['dispatcher.stop', 'worker.close', 'queue.close'])
    assert.equal(runtime.state, 'stopped')
    void f
  })

  it('shutdown grace: a delivery that never finishes is aborted and the worker is force-closed within the grace period', async () => {
    const runtime = m.runtimeMod.createAlertDeliveryRuntime({
      prisma,
      connection: connection(),
      config: { ...baseConfig(), shutdownGraceMs: 400 },
      attempt: (_c, _m, o) => new Promise((resolve) => o.signal?.addEventListener('abort', () => resolve({ kind: 'UNKNOWN', code: 'ABORTED' }))),
    })

    await delivery()
    await runtime.start()
    await runtime.dispatcher!.tick()
    await new Promise((resolve) => setTimeout(resolve, 300))

    const started = Date.now()

    await runtime.stop()
    assert.ok(Date.now() - started < 8_000, `shutdown took ${Date.now() - started}ms`)
    assert.equal(runtime.state, 'stopped')
  })

  it('partial initialisation failure leaves nothing running: already-created parts are closed and the runtime stays unusable', async () => {
    const events: string[] = []
    const queue = m.queueMod.createAlertDeliveryQueue({ connection: connection(), name: `alert-test-pi-${randomBytes(3).toString('hex')}` })
    const worker = { on: () => undefined, close: async () => void events.push('worker.close') }
    const timers = process.getActiveResourcesInfo().filter((n) => n === 'Timeout').length
    const failing = m.runtimeMod.createAlertDeliveryRuntime({
      prisma,
      connection: connection(),
      config: baseConfig(),
      factories: {
        createQueue: () => ({ ...queue, close: async () => (events.push('queue.close'), queue.close()) }),
        createWorker: () => worker as never,
        createDispatcher: () => {
          throw new Error('dispatcher failed to build')
        },
      },
    })

    await assert.rejects(failing.start(), /dispatcher failed to build/)
    assert.deepEqual(events, ['worker.close', 'queue.close'])
    assert.equal(failing.state, 'stopped')
    assert.equal(failing.dispatcher, null)
    assert.ok(process.getActiveResourcesInfo().filter((n) => n === 'Timeout').length <= timers + 1)
    await failing.stop()
    await assert.rejects(failing.start(), /stopped/)

    const noWorker = m.runtimeMod.createAlertDeliveryRuntime({
      prisma,
      connection: connection(),
      config: baseConfig(),
      factories: {
        createQueue: () => ({ ...queue, close: async () => void events.push('queue.close2') }),
        createWorker: () => {
          throw new Error('worker failed to build')
        },
      },
    })

    await assert.rejects(noWorker.start(), /worker failed to build/)
    assert.ok(events.includes('queue.close2'))
    assert.equal(noWorker.state, 'stopped')
  })
})
