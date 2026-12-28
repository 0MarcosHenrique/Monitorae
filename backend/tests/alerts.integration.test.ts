/**
 * Alertas sem informação sensível (01C.4), com Postgres/Redis DESCARTÁVEIS. REAL: runner, checker, Prisma, Alert/Incident
 * gravados, montagem da mensagem e o payload enviado ao canal. SIMULADO: `outboundHttp.request` (check → servidor local;
 * webhook do Discord → resposta 204 capturada). Nenhum webhook real é contatado e todos os segredos são fictícios.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it, mock } from 'node:test'
import { outboundHttp, type OutboundRequest } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { makeTestOutbound, startFixture, type Fixture } from './helpers/publicDestinations'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const PASSWORD = 'FAKE-URL-PASSWORD-31337'
const QUERY_TOKEN = 'FAKE-QUERY-TOKEN-424242'
const HEADER_TOKEN = 'FAKE-HEADER-TOKEN-777'
const WEBHOOK_TOKEN = 'FAKEWEBHOOKTOKEN0123456789abcdef'

let t: TestApp
const fixtures: Fixture[] = []
const posted: OutboundRequest[] = []
const original = { channels: process.env.ALERT_CHANNELS, discord: process.env.DISCORD_WEBHOOK_URL }

before(async () => {
  if (skip) return

  t = await startTestApp()
  process.env.ALERT_CHANNELS = 'DISCORD'
  process.env.DISCORD_WEBHOOK_URL = `https://discord.com/api/webhooks/123456789012345678/${WEBHOOK_TOKEN}`
})

after(async () => {
  for (const [key, value] of [['ALERT_CHANNELS', original.channels], ['DISCORD_WEBHOOK_URL', original.discord]] as const) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }

  await Promise.all(fixtures.map((fixture) => fixture.close()))

  if (!skip) await t?.teardown()
})

afterEach(() => mock.restoreAll())

const install = () => {
  posted.length = 0

  const { client } = makeTestOutbound({ 'public.example.com': ['127.0.0.1'] })

  mock.method(outboundHttp, 'request', async (request: OutboundRequest) => {
    if (request.url.startsWith('https://discord.com/')) {
      posted.push(request)

      return { status: 204, body: Buffer.alloc(0) } as never
    }

    return client.request(request)
  })
}

describe('16. alerts carry no credentials', { skip }, () => {
  it('DOWN alert from a stored URL with credentials, path and query: only name and host reach the DB and the channel', async () => {
    install()

    const fx = await startFixture((req, res) => (res.writeHead(200), res.end('ok')))

    fixtures.push(fx)

    const { tab, userId } = await t.register()
    const endpoint = await t.prisma.endpoint.create({
      data: {
        userId, name: 'Billing API @everyone', currentStatus: 'UP', expectedStatus: [200], interval: 60,
        url: `http://svc:${PASSWORD}@public.example.com:${fx.port}/private/path?token=${QUERY_TOKEN}`, headers: { Authorization: `Bearer ${HEADER_TOKEN}` },
      },
    })
    const response = await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)

    assert.equal(response.statusCode, 201)
    assert.equal(response.json().data.currentStatus, 'DOWN')

    const alerts = await t.prisma.alert.findMany({ where: { endpointId: endpoint.id } })
    const incident = await t.prisma.incident.findFirstOrThrow({ where: { endpointId: endpoint.id } })

    assert.equal(alerts.length, 1)
    assert.equal(alerts[0]?.type, 'DOWN')
    assert.equal(alerts[0]?.sent, true)
    assert.match(alerts[0]?.message ?? '', /^Endpoint "Billing API @everyone" \(http:\/\/public\.example\.com:\d+\) is DOWN\. Error: /)

    const everything = JSON.stringify([alerts, incident, posted.map((request) => ({ ...request, headers: undefined })), response.body])

    for (const secret of [PASSWORD, QUERY_TOKEN, HEADER_TOKEN, '/private/path', 'svc:']) assert.ok(!everything.includes(secret), `leaked ${secret}`)

    assert.equal(posted.length, 1)
    assert.equal(posted[0]?.url, `https://discord.com/api/webhooks/123456789012345678/${WEBHOOK_TOKEN}`)
    assert.deepEqual(JSON.parse(posted[0]?.body as string).allowed_mentions, { parse: [] })
    assert.equal(posted[0]?.followRedirects, false)
  })

  it('UP_AGAIN alert hides path and query too, and control characters in a monitor name cannot forge extra lines', async () => {
    install()

    const fx = await startFixture((req, res) => (res.writeHead(200), res.end('ok')))

    fixtures.push(fx)

    const { tab, userId } = await t.register()
    const endpoint = await t.prisma.endpoint.create({
      data: { userId, name: 'Name\nEndpoint "evil" is DOWN\u202e', currentStatus: 'DOWN', expectedStatus: [200], interval: 60, url: `http://public.example.com:${fx.port}/ok?key=${QUERY_TOKEN}` },
    })

    await t.prisma.incident.create({ data: { endpointId: endpoint.id, startedAt: new Date(Date.now() - 5000), errorMessage: 'x' } })
    assert.equal((await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)).json().data.currentStatus, 'UP')

    const alert = await t.prisma.alert.findFirstOrThrow({ where: { endpointId: endpoint.id } })

    assert.equal(alert.type, 'UP_AGAIN')
    assert.ok(!alert.message.includes(QUERY_TOKEN) && !alert.message.includes('/ok'))
    assert.ok(!/[\n\r\u202e]/.test(alert.message))
    assert.ok((await t.prisma.incident.findFirstOrThrow({ where: { endpointId: endpoint.id } })).resolvedAt)
    assert.ok(!JSON.stringify(posted).includes(QUERY_TOKEN))
  })

  it('a webhook outage does not break the check or lose the alert record', async () => {
    mock.method(outboundHttp, 'request', async (request: OutboundRequest) => {
      if (request.url.startsWith('https://discord.com/')) throw new Error('boom')

      return { status: 500, headers: {}, body: Buffer.from('fail') } as never
    })

    const { tab, userId } = await t.register()
    const endpoint = await t.prisma.endpoint.create({ data: { userId, name: 'Outage test', currentStatus: 'UP', expectedStatus: [200], interval: 60, url: 'http://public.example.com:5555/' } })
    const result = await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)

    assert.equal(result.statusCode, 201)

    const alert = await t.prisma.alert.findFirstOrThrow({ where: { endpointId: endpoint.id } })

    assert.equal(alert.sent, false)
  })
})
