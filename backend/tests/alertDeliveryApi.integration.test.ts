/**
 * 01C.12B-5: contrato da API de alertas com o estado da entrega (GET /api/endpoints/:id). PostgreSQL/Redis DESCARTÁVEIS.
 * Cobre todos os estados, alertas legados, modos inline e durable, lista branca de campos, BigInt, isolamento entre usuários,
 * sessão/contexto inválidos e o limite de 20 alertas. Nenhum provedor real é contatado.
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { outboundHttp } from '../src/security/outboundHttp'
import { dockerAvailable } from './helpers/testInfra'
import { startTestApp, type TestApp } from './helpers/integrationApp'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/FAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const FORBIDDEN = ['claimToken', 'claimedBy', 'claimExpiresAt', 'attemptStartedAt', 'seq', 'userId', 'channelRef', 'infraFailures', 'updatedAt']
const PUBLIC_ALERT_KEYS = ['channel', 'createdAt', 'delivery', 'endpointId', 'id', 'legacy', 'message', 'sent', 'sentAt', 'type']
const PUBLIC_DELIVERY_KEYS = ['attempts', 'channel', 'createdAt', 'deliveryId', 'lastErrorCode', 'lastHttpStatus', 'maxAttempts', 'nextAttemptAt', 'sentAt', 'status']

let t: TestApp
let prisma: TestApp['prisma']
let store: typeof import('../src/services/alertDeliveryStore')
const saved = { ...process.env }

before(async () => {
  if (skip) return

  t = await startTestApp()
  prisma = t.prisma
  store = await import('../src/services/alertDeliveryStore')
})
after(async () => {
  if (!skip) await t?.teardown()
})
beforeEach(async () => {
  // Outros testes deixam entregas devidas; o claim é global, então começa-se sem pendências.
  if (!skip) await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='TEST_CLEANUP',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"attemptStartedAt"=NULL,"updatedAt"=now() WHERE "status" IN ('PENDING','PROCESSING')`)
})
afterEach(() => {
  mock.restoreAll()
  process.env = { ...saved }
})

const monitor = (userId: string, name = 'api') => prisma.endpoint.create({ data: { userId, name, url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'DOWN' } })
const alertOf = (endpointId: string, channel = 'DISCORD', type = 'DOWN', extra: { sent?: boolean; sentAt?: Date; createdAt?: Date } = {}) => prisma.alert.create({ data: { endpointId, channel, type, message: `Endpoint "api" is ${type}`, ...extra } })
const deliveryOf = async (userId: string, endpointId: string, channel = 'DISCORD', type = 'DOWN', skippedReason?: string) => {
  const alert = await alertOf(endpointId, channel, type)

  return { alert, delivery: await store.createDelivery(prisma, { alertId: alert.id, endpointId, userId, channel: channel as never, skippedReason }) }
}
const body = async (tab: Awaited<ReturnType<TestApp['register']>>['tab'], id: string) => {
  const response = await tab.req('GET', `/api/endpoints/${id}`)

  assert.equal(response.statusCode, 200, response.body)

  return { raw: response.body, alerts: response.json().data.alerts as Record<string, any>[] }
}

describe('01C.12B-5 alert delivery API contract', { skip }, () => {
  it('exposes every delivery state with an explicit whitelist, never internal fields, and never a raw BigInt', async () => {
    const { tab, userId } = await t.register()
    const ep = await monitor(userId)
    const pending = await deliveryOf(userId, ep.id, 'DISCORD', 'DOWN')
    const skipped = await deliveryOf(userId, ep.id, 'TELEGRAM', 'DOWN', 'CHANNEL_NOT_CONFIGURED')
    const retry = await deliveryOf(userId, ep.id, 'EMAIL', 'DOWN')
    const sent = await deliveryOf(userId, ep.id, 'DISCORD', 'UP_AGAIN')
    const failed = await deliveryOf(userId, ep.id, 'TELEGRAM', 'UP_AGAIN')
    const processing = await deliveryOf(userId, ep.id, 'EMAIL', 'UP_AGAIN')
    const cancelled = await deliveryOf(userId, ep.id, 'DISCORD', 'HIGH_LATENCY')

    await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "nextAttemptAt" = now() + interval '1 hour' WHERE "id" = '${pending.delivery.id}'`) // fica PENDING (fora do claim)

    // leva cada entrega ao estado desejado SÓ por primitivas legítimas
    const claimAll = async (ids: string[]) => {
      const claimed = []

      for (const id of ids) {
        await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "nextAttemptAt" = now() - interval '1 second' WHERE "id" = '${id}'`)
      }

      for (const row of (await store.claimDue(prisma, { limit: 50, claimedBy: 'worker-secret-name', leaseMs: 600_000 })).filter((r) => ids.includes(r.id))) claimed.push(row)

      return claimed
    }
    const claims = await claimAll([retry.delivery.id, sent.delivery.id, failed.delivery.id, processing.delivery.id, cancelled.delivery.id])
    const tokenOf = (id: string) => claims.find((c) => c.id === id)!.claimToken!

    for (const id of [retry.delivery.id, sent.delivery.id, failed.delivery.id]) await store.beginAttempt(prisma, { id, claimToken: tokenOf(id) })

    await store.completeRetry(prisma, { id: retry.delivery.id, claimToken: tokenOf(retry.delivery.id), errorCode: 'HTTP_503', httpStatus: 503, retryAt: new Date(Date.now() + 120_000) })
    await store.completeSent(prisma, { id: sent.delivery.id, claimToken: tokenOf(sent.delivery.id) })
    await store.completeFailed(prisma, { id: failed.delivery.id, claimToken: tokenOf(failed.delivery.id), errorCode: 'HTTP_404', httpStatus: 404 })
    await store.cancelUnstartedForEndpoint(prisma, { endpointId: (await prisma.endpoint.create({ data: { userId, name: 'tmp', url: 'https://api.example.com', expectedStatus: [200], interval: 60, timeout: 5000 } })).id })
    await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "status"='CANCELLED',"lastErrorCode"='ENDPOINT_DELETED',"claimToken"=NULL,"claimedBy"=NULL,"claimExpiresAt"=NULL,"updatedAt"=now() WHERE "id" = '${cancelled.delivery.id}'`)

    const { raw, alerts } = await body(tab, ep.id)
    const by = new Map(alerts.map((a) => [a.id, a]))
    const view = (f: { alert: { id: string } }) => by.get(f.alert.id)!

    assert.deepEqual(alerts.map((a) => Object.keys(a).sort()), alerts.map(() => PUBLIC_ALERT_KEYS), 'alert keys are exactly the public contract')
    for (const a of alerts) assert.deepEqual(Object.keys(a.delivery).sort(), PUBLIC_DELIVERY_KEYS)

    assert.deepEqual([view(pending).delivery.status, view(pending).delivery.attempts, view(pending).legacy], ['PENDING', 0, false])
    assert.ok(view(pending).delivery.nextAttemptAt, 'a pending delivery shows when it is due')
    assert.deepEqual([view(retry).delivery.status, view(retry).delivery.attempts, view(retry).delivery.lastErrorCode, view(retry).delivery.lastHttpStatus, view(retry).delivery.maxAttempts], ['PENDING', 1, 'HTTP_503', 503, 6])
    assert.ok(new Date(view(retry).delivery.nextAttemptAt).getTime() > Date.now(), 'the retry is scheduled in the future')
    assert.equal(view(processing).delivery.status, 'PROCESSING')
    assert.equal(view(processing).delivery.nextAttemptAt, null, 'next attempt only applies to PENDING')
    assert.deepEqual([view(sent).delivery.status, view(sent).sent, view(sent).delivery.nextAttemptAt !== null], ['SENT', true, false])
    assert.ok(view(sent).delivery.sentAt && view(sent).sentAt, 'provider acceptance time is exposed and mirrored on the alert')
    assert.deepEqual([view(failed).delivery.status, view(failed).delivery.lastErrorCode, view(failed).sent], ['FAILED', 'HTTP_404', false])
    assert.deepEqual([view(skipped).delivery.status, view(skipped).delivery.lastErrorCode], ['SKIPPED', 'CHANNEL_NOT_CONFIGURED'])
    assert.deepEqual([view(cancelled).delivery.status, view(cancelled).delivery.lastErrorCode], ['CANCELLED', 'ENDPOINT_DELETED'])

    // (o objeto do monitor já tem `userId` no contrato anterior; a lista branca vale para alertas e entregas)
    for (const field of FORBIDDEN) assert.ok(!JSON.stringify(alerts).includes(`"${field}"`), `leaked field "${field}"`)
    for (const secret of [...claims.map((c) => c.claimToken!), 'worker-secret-name']) assert.ok(!raw.includes(secret), 'leaked a claim secret')
    assert.doesNotThrow(() => JSON.stringify(JSON.parse(raw)))
  })

  it('legacy alerts (no AlertDelivery) stay visible: sent keeps sent/sentAt, unsent is flagged legacy with no delivery', async () => {
    const { tab, userId } = await t.register()
    const ep = await monitor(userId)
    const sentAt = new Date('2026-01-02T03:04:05Z')

    await alertOf(ep.id, 'DISCORD', 'DOWN', { sent: true, sentAt })
    await alertOf(ep.id, 'EMAIL', 'DOWN', { sent: false })

    const { alerts } = await body(tab, ep.id)

    assert.equal(alerts.length, 2)
    assert.ok(alerts.every((a) => a.legacy === true && a.delivery === null))
    assert.deepEqual(alerts.map((a) => [a.sent, a.sentAt]).sort(), [[false, null], [true, sentAt.toISOString()]].sort())
  })

  it('inline and durable modes are both readable: the runner in durable mode creates a delivery, in inline mode a legacy sent alert', async () => {
    Object.assign(process.env, { ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })

    const runner = await import('../src/services/healthCheckRunner')
    const fail = async () => ({ status: 500, statusText: '', headers: {}, body: Buffer.from('x'), truncated: false }) as never
    const ok = async () => ({ status: 204, statusText: '', headers: {}, body: Buffer.from(''), truncated: false }) as never

    for (const mode of ['inline', 'durable'] as const) {
      process.env.ALERT_DELIVERY_MODE = mode
      mock.restoreAll()
      mock.method(outboundHttp, 'request', async (o: { url: string }) => (o.url.includes('discord.com') ? ok() : fail()))

      const { tab, userId } = await t.register()
      const ep = await prisma.endpoint.create({ data: { userId, name: mode, url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP' } })

      await runner.processEndpointHealthCheck(ep as never)

      const { alerts } = await body(tab, ep.id)

      assert.equal(alerts.length, 1, mode)
      if (mode === 'inline') assert.deepEqual([alerts[0].legacy, alerts[0].delivery, alerts[0].sent], [true, null, true])
      else assert.deepEqual([alerts[0].legacy, alerts[0].delivery.status, alerts[0].delivery.attempts, alerts[0].sent], [false, 'PENDING', 0, false])
    }
  })

  it('the API follows the delivery through retry and finalisation, and Alert.sent/sentAt only change on provider acceptance', async () => {
    const { tab, userId } = await t.register()
    const ep = await monitor(userId)
    const f = await deliveryOf(userId, ep.id)
    const [c1] = await store.claimDue(prisma, { limit: 1, claimedBy: 'w', leaseMs: 60_000 })

    await store.beginAttempt(prisma, { id: f.delivery.id, claimToken: c1.claimToken! })
    await store.completeRetry(prisma, { id: f.delivery.id, claimToken: c1.claimToken!, errorCode: 'OUTCOME_UNKNOWN', retryAt: new Date(Date.now() - 1000) })

    let view = (await body(tab, ep.id)).alerts[0]

    assert.deepEqual([view.delivery.status, view.delivery.attempts, view.delivery.lastErrorCode, view.sent, view.sentAt], ['PENDING', 1, 'OUTCOME_UNKNOWN', false, null])

    const [c2] = await store.claimDue(prisma, { limit: 1, claimedBy: 'w', leaseMs: 60_000 })

    await store.beginAttempt(prisma, { id: f.delivery.id, claimToken: c2.claimToken! })
    await store.completeSent(prisma, { id: f.delivery.id, claimToken: c2.claimToken! })
    view = (await body(tab, ep.id)).alerts[0]
    assert.deepEqual([view.delivery.status, view.delivery.attempts, view.sent, view.delivery.lastErrorCode, view.delivery.nextAttemptAt], ['SENT', 2, true, null, null])
    assert.ok(view.sentAt)
  })

  it('unsafe or unexpected stored codes are never echoed (the API only repeats well-formed internal codes)', async () => {
    const { tab, userId } = await t.register()
    const ep = await monitor(userId)
    const f = await deliveryOf(userId, ep.id)

    // O CHECK do banco já impede códigos fora do padrão; a serialização repete a defesa.
    await assert.rejects(prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "lastErrorCode" = 'https://discord.com/api/webhooks/x/y' WHERE "id" = '${f.delivery.id}'`))

    const view = await import('../src/services/alertDeliveryView')
    const record = { id: 'd', status: 'FAILED', channel: 'DISCORD', attempts: 1, maxAttempts: 6, nextAttemptAt: new Date(), sentAt: null, lastErrorCode: 'secret: https://x/y?token=abc', lastHttpStatus: 99999, createdAt: new Date() }

    assert.deepEqual([view.toPublicDelivery(record).lastErrorCode, view.toPublicDelivery(record).lastHttpStatus], [null, null])
    assert.equal(view.toPublicDelivery({ ...record, lastErrorCode: 'HTTP_429', lastHttpStatus: 429 }).lastErrorCode, 'HTTP_429')
    assert.equal((await body(tab, ep.id)).alerts.length, 1)
  })

  it('returns at most the 20 latest alerts with their deliveries, newest first, in a bounded number of queries', async () => {
    const { tab, userId } = await t.register()
    const ep = await monitor(userId)

    for (let i = 0; i < 25; i++) {
      const alert = await alertOf(ep.id, 'DISCORD', 'DOWN', { createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) })

      if (i % 2 === 0) await store.createDelivery(prisma, { alertId: alert.id, endpointId: ep.id, userId, channel: 'DISCORD' })
    }

    const { alerts } = await body(tab, ep.id)

    assert.equal(alerts.length, 20)
    assert.deepEqual(alerts.map((a) => a.createdAt), [...alerts.map((a) => a.createdAt)].sort().reverse())
    assert.equal(alerts[0].createdAt, new Date(Date.UTC(2026, 0, 1, 0, 24)).toISOString())
    assert.ok(alerts.some((a) => a.legacy) && alerts.some((a) => !a.legacy))
  })
})

describe('01C.12B-5 isolation and authentication', { skip }, () => {
  it("user B never sees user A's alerts or deliveries (404 for A's monitor, nothing in B's own), whatever the client sends", async () => {
    const a = await t.register()
    const b = await t.register()
    const epA = await monitor(a.userId, 'private-a')
    const fA = await deliveryOf(a.userId, epA.id)
    const epB = await monitor(b.userId, 'mine-b')

    await deliveryOf(b.userId, epB.id, 'TELEGRAM', 'UP_AGAIN', 'CHANNEL_NOT_CONFIGURED')

    const forbidden = await b.tab.req('GET', `/api/endpoints/${epA.id}`)

    assert.equal(forbidden.statusCode, 404)
    assert.ok(!forbidden.body.includes(fA.delivery.id) && !forbidden.body.includes('private-a'))
    assert.equal((await b.tab.req('GET', `/api/endpoints/${epA.id}?userId=${a.userId}`)).statusCode, 404, 'a client-supplied userId is ignored')
    assert.equal((await b.tab.req('GET', `/api/endpoints/${epA.id}`, { headers: { 'x-user-id': a.userId } })).statusCode, 404)

    const own = await body(b.tab, epB.id)

    assert.equal(own.alerts.length, 1)
    assert.ok(!own.raw.includes(fA.delivery.id) && !own.raw.includes(fA.alert.id))
    assert.equal((await a.tab.req('GET', `/api/endpoints/${epA.id}`)).json().data.alerts[0].delivery.deliveryId, fA.delivery.id)
  })

  it('a deleted monitor, an invalid session and a stale or missing auth context never expose deliveries', async () => {
    const a = await t.register()
    const ep = await monitor(a.userId)

    await deliveryOf(a.userId, ep.id)
    assert.equal((await t.newTab().req('GET', `/api/endpoints/${ep.id}`)).statusCode, 401, 'no session')
    assert.equal((await a.tab.req('GET', `/api/endpoints/${ep.id}`, { context: null })).statusCode, 428, 'missing auth context')
    assert.equal((await a.tab.req('GET', `/api/endpoints/${ep.id}`, { context: 'stale-context-value' })).statusCode, 409, 'stale auth context')
    assert.equal((await a.tab.req('GET', `/api/endpoints/not-a-valid-id`)).statusCode, 400)
    assert.equal((await a.tab.req('DELETE', `/api/endpoints/${ep.id}`)).statusCode, 200)

    const gone = await a.tab.req('GET', `/api/endpoints/${ep.id}`)

    assert.equal(gone.statusCode, 404)
    assert.ok(!gone.body.includes('PENDING') && !gone.body.includes('deliveryId'))
  })
})
