/**
 * Slots com dono, SMTP travado e perda de lease com WORKERS REAIS (01C.6): cada worker é um processo Node separado
 * (BullMQ + Redis + Postgres descartáveis; tests/helpers/workerProcess.ts). Reexecuta os cenários A, B e C do 01C.5.1.
 * Único item simulado: `outboundHttp.request` dentro do worker usa o cliente de teste (DNS falso → servidor local); o
 * SMTP é um servidor falso local e nenhum e-mail real é enviado. Cada processo é encerrado só pelo handle do spawn.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, afterEach, before, describe, it } from 'node:test'
import { LIMITS } from '../src/security/limits'
import { slotKey } from '../src/workers/userSlots'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { startFixture, type Fixture } from './helpers/publicDestinations'
import { dockerAvailable } from './helpers/testInfra'
import { startWorkerProcess, type WorkerProcess } from './helpers/workerProcess'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (condition: () => Promise<boolean> | boolean, timeoutMs: number, label: string) => {
  const started = Date.now()

  while (!(await condition())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out: ${label}`)

    await sleep(100)
  }
}

let t: TestApp
let queue: typeof import('../src/workers/healthCheckQueue').healthCheckQueue
const workers: WorkerProcess[] = []
const fixtures: Fixture[] = []
const servers: net.Server[] = []

const spawnWorker = async (env: Record<string, string> = {}) => {
  const worker = await startWorkerProcess(t.infra, env)

  workers.push(worker)

  return worker
}
const serve = async (handler: Parameters<typeof startFixture>[0]) => {
  const fixture = await startFixture(handler)

  fixtures.push(fixture)

  return fixture
}
const monitor = (userId: string, port: number, extra: Record<string, unknown> = {}) =>
  t.prisma.endpoint.create({ data: { userId, name: 'recovery', url: `http://public.example.com:${port}/`, expectedStatus: [200], interval: 300, timeout: 30_000, ...extra } })
const check = (endpointId: string) => queue.add('check', { endpointId })
const rows = (endpointId: string) => t.prisma.healthCheck.count({ where: { endpointId } })
const slotCount = (userId: string) => t.raw.zcard(slotKey(userId))
const closedPort = async () => {
  const fixture = await startFixture((_q, res) => res.end())
  const port = fixture.port

  await fixture.close()

  return port
}

before(async () => {
  if (skip) return

  t = await startTestApp()
  queue = (await import('../src/workers/healthCheckQueue')).healthCheckQueue
  await queue.obliterate({ force: true })
})

// Workers de um teste nunca podem consumir jobs do teste seguinte (ambientes de SMTP diferentes).
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.kill()
  await queue?.obliterate({ force: true })
})

after(async () => {
  for (const worker of workers) await worker.kill()
  for (const server of servers) server.close()
  await Promise.all(fixtures.map((fixture) => fixture.close()))

  if (!skip) await t?.teardown()
})

describe('A: a worker that dies holding slots does not block the user forever', { skip }, () => {
  it('after SIGKILL the abandoned slots expire on their own lease and the user is checked again (2 real workers)', async () => {
    const held: import('node:http').ServerResponse[] = []
    const hold = await serve((_req, res) => void held.push(res))
    const fast = await serve((_req, res) => (res.writeHead(200), res.end('ok')))
    const { userId } = await t.register()
    const [m1, m2] = [await monitor(userId, hold.port), await monitor(userId, hold.port)]
    const [f1, f2] = [await monitor(userId, fast.port), await monitor(userId, fast.port)]
    const w1 = await spawnWorker()

    await check(m1.id)
    await check(m2.id)
    await until(() => held.length === 2, 15_000, 'two checks in flight')
    assert.equal(await slotCount(userId), 2)

    await w1.kill()
    assert.equal(await slotCount(userId), 2, 'the dead worker cannot release; the slots are abandoned')

    // Os jobs interrompidos serão recuperados pelo BullMQ; desativá-los evita que ocupem slots neste teste.
    await t.prisma.endpoint.updateMany({ where: { id: { in: [m1.id, m2.id] } }, data: { isActive: false } })
    await spawnWorker()

    const started = Date.now()

    await check(f1.id)
    await check(f2.id)
    await sleep(3000)
    assert.equal((await rows(f1.id)) + (await rows(f2.id)), 0, 'the abandoned slots were ignored too early')
    await until(async () => (await rows(f1.id)) > 0 && (await rows(f2.id)) > 0, LIMITS.workerSlotLeaseMs + 15_000, 'healthy monitors checked after lease expiry')

    const waited = Date.now() - started

    assert.ok(waited <= LIMITS.workerSlotLeaseMs + 10_000, `waited ${waited}ms (lease ${LIMITS.workerSlotLeaseMs}ms)`)
    await until(async () => (await slotCount(userId)) === 0, 5000, 'slots released')
    console.log(`A: user blocked for ${(waited / 1000).toFixed(1)}s after the worker died (lease ${LIMITS.workerSlotLeaseMs / 1000}s); before the fix: indefinitely`)
  })
})

describe('C: slow SMTP no longer ties up the worker slots', { skip }, () => {
  it('four notifications stuck on a silent SMTP server release their slots in seconds; a healthy user is checked; HealthChecks are persisted first', async () => {
    const sockets: net.Socket[] = []
    const smtp = net.createServer((socket) => (sockets.push(socket), socket.resume(), socket.on('error', () => undefined), socket.write('220 fake.invalid ESMTP\r\n')))

    servers.push(smtp)
    await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve))

    const smtpPort = (smtp.address() as net.AddressInfo).port
    const fast = await serve((_req, res) => (res.writeHead(200), res.end('ok')))
    const dead = await closedPort()
    const [a, b, c] = [await t.register(), await t.register(), await t.register()]
    const down = (userId: string) => monitor(userId, dead, { timeout: 3000, currentStatus: 'UP' })
    const stuck = [await down(a.userId), await down(a.userId), await down(b.userId), await down(b.userId)]
    const healthy = await monitor(c.userId, fast.port)

    await spawnWorker({ ALERT_CHANNELS: 'EMAIL', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(smtpPort), SMTP_USER: 'u', SMTP_PASS: 'p', ALERT_EMAIL_FROM: 'a@example.test', ALERT_EMAIL_TO: 'b@example.test' })

    const started = Date.now()

    for (const endpoint of stuck) await check(endpoint.id)

    await until(async () => (await queue.getActiveCount()) === 4, 10_000, 'four slots busy')
    await sleep(1500)
    await check(healthy.id)

    // Os HealthChecks já estão gravados enquanto o e-mail trava.
    assert.ok((await Promise.all(stuck.map((endpoint) => rows(endpoint.id)))).every((count) => count === 1), 'HealthCheck not persisted before the alert finished')
    assert.equal(await rows(healthy.id), 0, 'worker was not saturated')

    await until(async () => (await rows(healthy.id)) > 0, 25_000, 'healthy user checked')

    const waited = Date.now() - started

    assert.ok(waited < LIMITS.smtpSocketTimeoutMs + 10_000, `healthy user waited ${waited}ms`)
    await until(async () => (await queue.getActiveCount()) === 0, 15_000, 'notification jobs finished')
    assert.equal(await slotCount(a.userId), 0)
    assert.equal(await slotCount(b.userId), 0)

    const alerts = await t.prisma.alert.findMany({ where: { endpointId: { in: stuck.map((endpoint) => endpoint.id) } } })

    assert.equal(alerts.length, 4)
    assert.ok(alerts.every((alert) => alert.sent === false))
    assert.equal(await t.prisma.incident.count({ where: { endpointId: { in: stuck.map((endpoint) => endpoint.id) } } }), 4)
    console.log(`C: healthy user waited ${(waited / 1000).toFixed(1)}s behind 4 stuck notifications (before the fix: > 23s and unbounded)`)
  })
})

describe('B: a check that loses its lease is aborted before the slot can be reused', { skip }, () => {
  it('Redis scripts unavailable to a running worker: its checks are aborted (connection closed, nothing recorded), and a new generation then runs without exceeding the limit', async () => {
    const held: import('node:http').ServerResponse[] = []
    let current = 0
    let peak = 0
    const hold = await serve((_req, res) => {
      current += 1
      peak = Math.max(peak, current)
      held.push(res)
      res.on('close', () => (current -= 1))
    })
    const { userId } = await t.register()
    const olds = [await monitor(userId, hold.port), await monitor(userId, hold.port)]
    const news = [await monitor(userId, hold.port), await monitor(userId, hold.port), await monitor(userId, hold.port)]

    await spawnWorker()

    for (const endpoint of olds) await check(endpoint.id)

    await until(() => held.length === 2, 15_000, 'two checks in flight')
    await t.denyRedis('eval') // renovações do lease passam a falhar (acquire/release também)

    const started = Date.now()

    await until(() => current === 0, LIMITS.workerSlotLeaseMs + 10_000, 'running checks aborted')

    const abortedAfter = Date.now() - started

    assert.ok(abortedAfter <= LIMITS.workerSlotLeaseMs + 2000, `aborted after ${abortedAfter}ms (lease ${LIMITS.workerSlotLeaseMs}ms)`)
    await t.allowRedis('eval')

    for (const endpoint of olds) assert.equal(await rows(endpoint.id), 0, 'an aborted check must not be recorded as DOWN')

    for (const endpoint of news) await check(endpoint.id)

    await until(() => held.length >= 4, 20_000, 'new generation running')
    await sleep(2500)
    assert.ok(peak <= LIMITS.workerInFlightPerUser, `peak concurrent checks for the user was ${peak}`)
    console.log(`B: running checks aborted ${(abortedAfter / 1000).toFixed(1)}s after Redis stopped answering; peak concurrency afterwards ${peak} (limit ${LIMITS.workerInFlightPerUser})`)
  })
})

describe('5: two real worker processes share the per-user limit', { skip }, () => {
  it('six slow monitors of one user never run more than two at a time across two workers; another user is not delayed', async () => {
    let current = 0
    let peak = 0
    const slow = await serve((_req, res) => {
      current += 1
      peak = Math.max(peak, current)
      setTimeout(() => ((current -= 1), res.writeHead(200), res.end('ok')), 1500)
    })
    const fast = await serve((_req, res) => (res.writeHead(200), res.end('ok')))
    const [a, b] = [await t.register(), await t.register()]
    const slows = await Promise.all([0, 1, 2, 3, 4, 5].map(() => monitor(a.userId, slow.port)))
    const healthy = await monitor(b.userId, fast.port)

    await spawnWorker()
    await spawnWorker()

    const started = Date.now()

    for (const endpoint of slows) await check(endpoint.id)

    await check(healthy.id)
    await until(async () => (await rows(healthy.id)) > 0, 10_000, 'other user checked')
    assert.ok(Date.now() - started < 3000, `other user waited ${Date.now() - started}ms`)
    await until(async () => (await Promise.all(slows.map((endpoint) => rows(endpoint.id)))).every((count) => count === 1), 30_000, 'all slow checks done')
    assert.ok(peak <= LIMITS.workerInFlightPerUser, `peak ${peak}`)
    assert.equal(await slotCount(a.userId), 0)
  })
})
