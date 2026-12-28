/**
 * Integração do conector SSRF com a API e o worker (01C.3), sobre Postgres e Redis DESCARTÁVEIS
 * (`startTestApp`: containers `monitorae-test-*`, portas aleatórias, sem volumes).
 *
 *  - Check manual: `POST /api/endpoints/:id/check` na aplicação Fastify real (`buildApp`).
 *  - Worker: o `Worker` BullMQ real (`healthCheckProcessor`) consumindo um job da fila real.
 *
 * REAL: API, autenticação/CSRF, Prisma, Redis/BullMQ, runner, checker e conector de produção (nos casos de bloqueio).
 * SIMULADO: nos casos de caminho feliz, só `outboundHttp.request` é trocado por um cliente de teste (DNS falso +
 * política "só 127.0.0.1"), para alcançar servidores locais. Não há opção de produção para isso.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it, mock } from 'node:test'
import { outboundHttp } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { dockerAvailable } from './helpers/testInfra'
import { makeTestOutbound, startFixture, type Fixture } from './helpers/publicDestinations'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const SECRET = 'SUPERSECRET-77aa'

let t: TestApp
const fixtures: Fixture[] = []
const workerState: { close?: () => Promise<void> } = {}

const serve = async (handler: Parameters<typeof startFixture>[0]) => {
  const fixture = await startFixture(handler)

  fixtures.push(fixture)

  return fixture
}

const installTestClient = () => {
  const { client } = makeTestOutbound({ 'public.example.com': ['127.0.0.1'], 'private.example.com': ['10.0.0.5'] })

  mock.method(outboundHttp, 'request', client.request)
}

const createEndpoint = (userId: string, data: { url: string; method?: string; headers?: object; body?: object; expectedBodyContains?: string; expectedStatus?: number[] }) =>
  t.prisma.endpoint.create({
    data: { userId, name: 'integration', method: 'GET', expectedStatus: [200], interval: 60, timeout: 3000, ...data },
  })

before(async () => {
  if (!skip) t = await startTestApp()
})

after(async () => {
  await workerState.close?.()
  await Promise.all(fixtures.map((fixture) => fixture.close()))

  if (!skip) await t?.teardown()
})

afterEach(() => mock.restoreAll())

describe('17. manual check through the API', { skip }, () => {
  it('runs a legitimate POST check against a public destination and stores the result', async () => {
    installTestClient()

    const fx = await serve((req, res) => (res.writeHead(200, { 'content-type': 'application/json' }), res.end('{"status":"ready"}')))
    const { tab, userId } = await t.register()
    const endpoint = await createEndpoint(userId, { url: `http://public.example.com:${fx.port}/hook`, method: 'POST', headers: { 'X-Key': 'k1' }, body: { ping: true }, expectedBodyContains: 'ready' })
    const response = await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)

    assert.equal(response.statusCode, 201)

    const data = response.json().data

    assert.deepEqual([data.result.isUp, data.result.statusCode, data.currentStatus], [true, 200, 'UP'])
    assert.deepEqual([fx.hits[0]?.method, fx.hits[0]?.body, fx.hits[0]?.headers['x-key']], ['POST', '{"ping":true}', 'k1'])

    const stored = await t.prisma.healthCheck.findFirst({ where: { endpointId: endpoint.id } })

    assert.deepEqual([stored?.isUp, stored?.statusCode, stored?.responseBody, stored?.errorMessage], [true, 200, '{"status":"ready"}', null])
  })

  it('a stored URL pointing at an internal service is refused at execution time: DOWN, sanitized, no connection (production connector)', async () => {
    const internal = await serve((req, res) => (res.writeHead(200), res.end(`internal ${SECRET}`)))
    const { tab, userId } = await t.register()
    const urls = [`http://127.0.0.1:${internal.port}/`, `http://localhost:${internal.port}/`, 'http://169.254.169.254/latest/meta-data/', 'http://redis:6379/', 'http://10.0.0.1/', 'http://[::1]/']

    for (const url of urls) {
      const endpoint = await createEndpoint(userId, { url, headers: { Authorization: `Bearer ${SECRET}` } })
      const response = await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)

      assert.equal(response.statusCode, 201, url)

      const data = response.json().data

      assert.deepEqual([data.result.isUp, data.result.statusCode, data.currentStatus, data.result.responseBody], [false, null, 'DOWN', null], url)
      assert.equal(data.result.errorMessage, 'Destino não permitido pela política de segurança')
      assert.ok(!response.body.includes(SECRET) && !response.body.includes('internal'), url)
    }

    assert.equal(internal.connections, 0)
  })

  it('a redirect from a public destination to an internal one is refused in a manual check', async () => {
    installTestClient()

    const internal = await serve((req, res) => (res.writeHead(200), res.end('internal')))
    const origin = await serve((req, res) => (res.writeHead(302, { location: `http://127.0.0.1:${internal.port}/` }), res.end()))
    const { tab, userId } = await t.register()
    const endpoint = await createEndpoint(userId, { url: `http://public.example.com:${origin.port}/` })
    const data = (await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)).json().data

    assert.deepEqual([data.result.isUp, data.result.errorMessage], [false, 'Destino não permitido pela política de segurança'])
    assert.equal(internal.connections, 0)
  })

  it("another user's endpoint is still not checkable (isolation preserved)", async () => {
    const { userId } = await t.register()
    const { tab: other } = await t.register()
    const endpoint = await createEndpoint(userId, { url: 'http://public.example.com/' })

    assert.equal((await other.req('POST', `/api/endpoints/${endpoint.id}/check`)).statusCode, 404)
  })
})

describe('18. check executed by the BullMQ worker', { skip }, () => {
  const runJob = async (endpointId: string, data: Record<string, unknown>) => {
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')

    await healthCheckQueue.add('check', { endpointId, ...data } as never)
  }
  const resultFor = async (endpointId: string) => {
    await waitUntilAsync(async () => (await t.prisma.healthCheck.count({ where: { endpointId } })) > 0, 15_000)

    return t.prisma.healthCheck.findFirstOrThrow({ where: { endpointId } })
  }
  /**
   * Desde a 01C.7 o HealthCheck é gravado sozinho e o status do monitor é atualizado numa SEGUNDA transação. Quem lê
   * `currentStatus` logo depois de ver a linha do HealthCheck corre contra essa transação: espera-se o status final.
   */
  const statusAfterCheck = async (endpointId: string) => {
    await waitUntilAsync(async () => (await t.prisma.endpoint.findUniqueOrThrow({ where: { id: endpointId } })).currentStatus !== null, 15_000)

    return (await t.prisma.endpoint.findUniqueOrThrow({ where: { id: endpointId } })).currentStatus
  }
  const waitUntilAsync = async (condition: () => Promise<boolean>, timeoutMs: number) => {
    const started = Date.now()

    while (!(await condition())) {
      if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for the worker')

      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  before(async () => {
    if (skip) return

    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')

    await healthCheckQueue.obliterate({ force: true })

    const { healthCheckWorker, closeHealthCheckWorker } = await import('../src/workers/healthCheckProcessor')

    workerState.close = closeHealthCheckWorker
    await healthCheckWorker.waitUntilReady()
  })

  it('processes a job against a public destination: UP, stored with the legacy body shape', async () => {
    installTestClient()

    const fx = await serve((req, res) => (res.writeHead(200), res.end('{ "ok": true }')))
    const { userId } = await t.register()
    const endpoint = await createEndpoint(userId, { url: `http://public.example.com:${fx.port}/w` })

    await runJob(endpoint.id, {})

    const stored = await resultFor(endpoint.id)

    assert.deepEqual([stored.isUp, stored.statusCode, stored.responseBody, stored.errorMessage], [true, 200, '{"ok":true}', null])
    assert.equal(await statusAfterCheck(endpoint.id), 'UP')
  })

  it('processes a job whose stored URL is internal: DOWN with a sanitized error and no connection (production connector)', async () => {
    const internal = await serve((req, res) => (res.writeHead(200), res.end('internal')))
    const { userId } = await t.register()
    const url = `http://127.0.0.1:${internal.port}/admin?token=${SECRET}`
    const endpoint = await createEndpoint(userId, { url, headers: { Authorization: `Bearer ${SECRET}` } })

    await runJob(endpoint.id, {})

    const stored = await resultFor(endpoint.id)

    assert.deepEqual([stored.isUp, stored.statusCode, stored.responseBody, stored.errorMessage], [false, null, null, 'Destino não permitido pela política de segurança'])
    assert.equal(internal.connections, 0)
    assert.ok(!JSON.stringify(stored).includes(SECRET))
  })

  it('a worker-run check follows a safe redirect but refuses one that leads inside', async () => {
    installTestClient()

    const internal = await serve((req, res) => (res.writeHead(200), res.end('internal')))
    const origin = await serve((req, res, f) =>
      req.url === '/evil' ? (res.writeHead(302, { location: `http://127.0.0.1:${internal.port}/` }), res.end()) : req.url === '/old' ? (res.writeHead(301, { location: `http://public.example.com:${f.port}/new` }), res.end()) : (res.writeHead(200), res.end('new')))
    const { userId } = await t.register()
    const good = await createEndpoint(userId, { url: `http://public.example.com:${origin.port}/old` })
    const bad = await createEndpoint(userId, { url: `http://public.example.com:${origin.port}/evil` })

    await runJob(good.id, {})
    await runJob(bad.id, {})

    assert.deepEqual([(await resultFor(good.id)).isUp, (await resultFor(bad.id)).errorMessage], [true, 'Destino não permitido pela política de segurança'])
    assert.equal(internal.connections, 0)
  })
})
