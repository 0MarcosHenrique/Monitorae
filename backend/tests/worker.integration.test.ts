/**
 * Worker BullMQ endurecido (01C.4) com Redis e Postgres DESCARTÁVEIS: concorrência limitada com cota de execução por
 * usuário (monitor lento não bloqueia outros), jobs atrasados/obsoletos/repetidos, ausência de segredos no Redis e
 * limpeza de jobs concluídos. REAL: Worker/Queue BullMQ, Redis (scripts Lua), Prisma, runner e checker. SIMULADO: só
 * `outboundHttp.request` (DNS falso → servidor local) para os checks alcançarem servidores locais.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it, mock } from 'node:test'
import { LIMITS } from '../src/security/limits'
import { outboundHttp } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { makeTestOutbound, startFixture, type Fixture } from './helpers/publicDestinations'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const SECRET = 'SECRET-JOB-HEADER-8841'

let t: TestApp
let closeWorker: (() => Promise<void>) | undefined
const fixtures: Fixture[] = []

const serve = async (handler: Parameters<typeof startFixture>[0]) => {
  const fixture = await startFixture(handler)

  fixtures.push(fixture)

  return fixture
}
const until = async (condition: () => Promise<boolean>, timeoutMs: number, label: string) => {
  const started = Date.now()

  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out: ${label}`)

    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}
const rows = (endpointId: string) => t.prisma.healthCheck.count({ where: { endpointId } })
const slotsHeld = (userId: string) => t.raw.zcard(`monitorae:worker:slots:${userId}`)
/**
 * A linha do HealthCheck é gravada DENTRO do slot e o slot só é devolvido depois (no `finally`), então "a linha existe" não
 * implica "o slot já foi liberado". Espera-se a condição final com prazo explícito; se o slot vazasse, o prazo estoura e o
 * teste falha (ver SLOT_RELEASE_DEADLINE_MS: muito maior que a liberação real, muito menor que o lease de 30 s).
 */
const SLOT_RELEASE_DEADLINE_MS = 5000
const untilSlotsReleased = (userId: string) => until(async () => (await slotsHeld(userId)) === 0, SLOT_RELEASE_DEADLINE_MS, `slots of ${userId} released`)
const monitor = (userId: string, url: string, extra: Record<string, unknown> = {}) =>
  t.prisma.endpoint.create({ data: { userId, name: 'worker test', url, expectedStatus: [200], interval: 60, timeout: 8000, ...extra } })

before(async () => {
  if (skip) return

  t = await startTestApp()

  const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')

  await healthCheckQueue.obliterate({ force: true })

  const processor = await import('../src/workers/healthCheckProcessor')

  closeWorker = processor.closeHealthCheckWorker
  await processor.healthCheckWorker.waitUntilReady()
})

after(async () => {
  await closeWorker?.()
  await Promise.all(fixtures.map((fixture) => fixture.close()))

  if (!skip) await t?.teardown()
})

afterEach(() => mock.restoreAll())

const install = () => {
  const { client } = makeTestOutbound({ 'public.example.com': ['127.0.0.1'] })

  mock.method(outboundHttp, 'request', client.request)
}

describe('12. slow monitors do not starve other users', { skip }, () => {
  it('a user with many slow monitors uses at most the per-user slots; another user is checked promptly; slots are released', async () => {
    install()

    let current = 0
    let peak = 0
    const slow = await serve((req, res) => {
      current += 1
      peak = Math.max(peak, current)
      setTimeout(() => {
        current -= 1
        res.writeHead(200)
        res.end('slow ok')
      }, 2500)
    })
    const fast = await serve((req, res) => (res.writeHead(200), res.end('fast ok')))
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')
    const a = await t.register()
    const b = await t.register()
    const slowMonitors = await Promise.all([0, 1, 2, 3].map((index) => monitor(a.userId, `http://public.example.com:${slow.port}/a${index}`)))
    const healthy = await monitor(b.userId, `http://public.example.com:${fast.port}/`)
    const started = Date.now()

    for (const endpoint of slowMonitors) await healthCheckQueue.add('check', { endpointId: endpoint.id })

    await healthCheckQueue.add('check', { endpointId: healthy.id })
    await until(async () => (await rows(healthy.id)) > 0, 4000, 'healthy monitor checked')
    assert.ok(Date.now() - started < 1800, `healthy monitor waited ${Date.now() - started}ms behind slow ones`)

    await until(async () => (await Promise.all(slowMonitors.map((endpoint) => rows(endpoint.id)))).every((count) => count === 1), 20_000, 'every slow monitor eventually checked')
    assert.ok(peak <= LIMITS.workerInFlightPerUser, `peak concurrent slow checks was ${peak}`)
    await untilSlotsReleased(a.userId)
    await untilSlotsReleased(b.userId)

    for (const endpoint of slowMonitors) {
      const check = await t.prisma.healthCheck.findFirstOrThrow({ where: { endpointId: endpoint.id } })

      assert.deepEqual([check.isUp, check.statusCode], [true, 200])
    }
  })

  it('a monitor that hits its deadline frees its slot and is recorded as a timeout', async () => {
    install()

    const silent = await serve(() => undefined)
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')
    const { userId } = await t.register()
    const endpoint = await monitor(userId, `http://public.example.com:${silent.port}/`, { timeout: 1000 })

    await healthCheckQueue.add('check', { endpointId: endpoint.id })
    await until(async () => (await rows(endpoint.id)) > 0, 6000, 'timeout recorded')

    const check = await t.prisma.healthCheck.findFirstOrThrow({ where: { endpointId: endpoint.id } })

    assert.deepEqual([check.isUp, check.errorMessage], [false, 'Timeout após 1000ms'])
    await untilSlotsReleased(userId)
  })
})

describe('13. delayed, stale and repeated jobs', { skip }, () => {
  it('a delayed job runs only after its delay', async () => {
    install()

    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')
    const { userId } = await t.register()
    const endpoint = await monitor(userId, `http://public.example.com:${fx.port}/`)

    await healthCheckQueue.add('check', { endpointId: endpoint.id }, { delay: 1500 })
    await new Promise((resolve) => setTimeout(resolve, 700))
    assert.equal(await rows(endpoint.id), 0)
    await until(async () => (await rows(endpoint.id)) === 1, 5000, 'delayed job executed')
  })

  it('a job that sat in the queue far beyond its interval is discarded instead of replayed; fresh ones run', async () => {
    install()

    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')
    const { userId } = await t.register()
    const endpoint = await monitor(userId, `http://public.example.com:${fx.port}/`)

    await healthCheckQueue.add('check', { endpointId: endpoint.id }, { timestamp: Date.now() - 20 * 60_000 })
    await healthCheckQueue.add('check', { endpointId: endpoint.id })
    await until(async () => (await rows(endpoint.id)) >= 1, 5000, 'fresh job executed')
    await new Promise((resolve) => setTimeout(resolve, 600))
    assert.equal(await rows(endpoint.id), 1)
    assert.equal(fx.hits.length, 1)
  })

  it('inactive and deleted monitors are ignored by queued jobs', async () => {
    install()

    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')
    const { userId } = await t.register()
    const endpoint = await monitor(userId, `http://public.example.com:${fx.port}/`, { isActive: false })

    await healthCheckQueue.add('check', { endpointId: endpoint.id })
    await healthCheckQueue.add('check', { endpointId: '00000000-0000-4000-8000-000000000000' })
    await new Promise((resolve) => setTimeout(resolve, 800))
    assert.equal(fx.hits.length, 0)
    assert.equal(await rows(endpoint.id), 0)
  })

  it('scheduling the same monitor twice keeps ONE repeatable job, with only the monitor id (no URL, headers or secrets) in Redis', async () => {
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')
    const { addEndpointJob } = await import('../src/workers/scheduler')
    const { userId } = await t.register()
    const endpoint = await monitor(userId, 'https://api.example.com/health?token=URLSECRET-77', { headers: { Authorization: `Bearer ${SECRET}` }, body: { password: 'BODYSECRET-99' }, interval: 3600 })

    const previous = (await healthCheckQueue.getRepeatableJobs()).length

    await addEndpointJob(endpoint)
    await addEndpointJob(endpoint)

    const repeatables = await healthCheckQueue.getRepeatableJobs()

    assert.equal(repeatables.length, previous + 1)

    const keys = await t.raw.keys('bull:health-checks:*')
    const values: string[] = []

    for (const key of keys) {
      const type = await t.raw.type(key)

      if (type === 'hash') values.push(JSON.stringify(await t.raw.hgetall(key)))
      else if (type === 'string') values.push((await t.raw.get(key)) ?? '')
      else if (type === 'zset') values.push(JSON.stringify(await t.raw.zrange(key, 0, -1)))
      else if (type === 'list') values.push(JSON.stringify(await t.raw.lrange(key, 0, -1)))
    }

    const dump = values.join('\n')

    assert.ok(dump.includes(endpoint.id))
    for (const secret of [SECRET, 'URLSECRET-77', 'BODYSECRET-99', 'api.example.com']) assert.ok(!dump.includes(secret), `Redis holds "${secret}"`)

    for (const job of repeatables) await healthCheckQueue.removeRepeatableByKey(job.key)
  })

  it('completed and failed jobs are pruned (bounded Redis growth) and delivery attempts stay at two', async () => {
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')

    assert.deepEqual(healthCheckQueue.defaultJobOptions.removeOnComplete, { count: 100, age: 3600 })
    assert.deepEqual(healthCheckQueue.defaultJobOptions.removeOnFail, { count: 200, age: 86_400 })
    assert.equal(healthCheckQueue.defaultJobOptions.attempts, 2)
  })

  it('isStaleJob: lag is measured from the scheduled time (timestamp + delay), threshold max(2×interval, 60s)', async () => {
    const { isStaleJob } = await import('../src/workers/healthCheckProcessor')
    const job = (timestamp: number, delay: number, processedOn: number) => ({ timestamp, processedOn, opts: { delay } }) as never

    assert.equal(isStaleJob(job(0, 60_000, 61_000), 60), false)
    assert.equal(isStaleJob(job(0, 60_000, 60_000 + 119_000), 60), false)
    assert.equal(isStaleJob(job(0, 60_000, 60_000 + 121_000), 60), true)
    assert.equal(isStaleJob(job(0, 0, 59_000), 30), false)
    assert.equal(isStaleJob(job(0, 0, 61_000), 30), true)
    assert.equal(isStaleJob(job(0, 0, 61_000), 3600), false)
  })
})
