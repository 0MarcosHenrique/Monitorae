/**
 * Teto de checks manuais simultâneos por processo da API (01C.6, achado E): a capacidade é reservada ANTES de qualquer
 * await e devolvida uma única vez, então 20 ou 40 requisições concorrentes nunca passam do limite. REAL: Fastify, sessão
 * e CSRF, Prisma, Redis (rate limit por usuário). SIMULADO: só `outboundHttp.request` (segura a resposta por 1,5 s).
 */
import assert from 'node:assert/strict'
import { after, afterEach, before, describe, it, mock } from 'node:test'
import { LIMITS } from '../src/security/limits'
import { outboundHttp } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const ok = { status: 200, statusText: 'OK', headers: {}, body: Buffer.from('ok'), truncated: false }

let t: TestApp
let current = 0
let peak = 0

before(async () => {
  if (!skip) t = await startTestApp()
})
after(async () => {
  if (!skip) await t?.teardown()
})
afterEach(() => {
  mock.restoreAll()
  current = 0
  peak = 0
})

const holdChecks = (ms = 1500) =>
  mock.method(outboundHttp, 'request', async () => {
    current += 1
    peak = Math.max(peak, current)
    await sleep(ms)
    current -= 1

    return ok as never
  })

const usersWithMonitors = async (count: number) =>
  Promise.all(
    Array.from({ length: count }, async () => {
      const { tab, userId } = await t.register()
      const endpoint = await t.prisma.endpoint.create({ data: { userId, name: 'cap', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000 } })

      return { tab, endpoint }
    }),
  )

const burst = async (users: Awaited<ReturnType<typeof usersWithMonitors>>, total: number) => {
  const responses = await Promise.all(Array.from({ length: total }, (_, i) => users[i % users.length].tab.req('POST', `/api/endpoints/${users[i % users.length].endpoint.id}/check`)))
  const codes: Record<number, number> = {}

  for (const response of responses) codes[response.statusCode] = (codes[response.statusCode] ?? 0) + 1

  return { responses, codes }
}

describe('manual checks: simultaneous capacity is reserved atomically', { skip }, () => {
  for (const total of [20, 40]) {
    it(`17: ${total} concurrent requests never exceed ${LIMITS.manualChecksInFlight} checks in flight; the rest get 429 and capacity is fully returned`, async () => {
      holdChecks()

      const users = await usersWithMonitors(4)
      const { responses, codes } = await burst(users, total)

      assert.ok(peak <= LIMITS.manualChecksInFlight, `peak ${peak}`)
      assert.equal(codes[201], LIMITS.manualChecksInFlight)
      assert.equal(codes[429], total - LIMITS.manualChecksInFlight)
      assert.ok(responses.filter((response) => response.statusCode === 429).every((response) => response.headers['retry-after']))

      // Sem vazamento nem contagem negativa: uma segunda onda inteira passa (cada usuário gastou menos de 10 por minuto).
      const second = await burst(users, LIMITS.manualChecksInFlight)

      assert.deepEqual(second.codes, { 201: LIMITS.manualChecksInFlight })
      assert.ok(peak <= LIMITS.manualChecksInFlight)
    })
  }

  it('the per-user rate limit (10/min, Redis) still applies, and a rate-limited request does not keep capacity', async () => {
    mock.method(outboundHttp, 'request', async () => ok as never)

    const [user] = await usersWithMonitors(1)
    const codes: number[] = []
    let retryAfter: unknown

    for (let i = 0; i < LIMITS.manualChecksPerMinute + 1; i++) {
      const response = await user.tab.req('POST', `/api/endpoints/${user.endpoint.id}/check`)

      codes.push(response.statusCode)
      retryAfter = response.headers['retry-after']
    }

    assert.deepEqual(codes, [...Array(LIMITS.manualChecksPerMinute).fill(201), 429])
    assert.ok(Number(retryAfter) >= 1)

    // As recusas por rate limit devolveram a reserva: outro usuário roda normalmente com a capacidade cheia.
    const others = await usersWithMonitors(2)

    holdChecks()
    assert.deepEqual((await burst(others, LIMITS.manualChecksInFlight)).codes, { 201: LIMITS.manualChecksInFlight })
  })

  it('capacity is returned when the check throws, the monitor does not exist, or the id is invalid', async () => {
    const users = await usersWithMonitors(2)

    mock.method(outboundHttp, 'request', async () => {
      throw new Error('boom')
    })

    // O runner converte a falha em DOWN (201); as demais saídas precoces também devolvem a reserva.
    for (let i = 0; i < 3; i++) await users[0].tab.req('POST', `/api/endpoints/${users[0].endpoint.id}/check`)

    for (let i = 0; i < 3; i++) assert.equal((await users[1].tab.req('POST', '/api/endpoints/00000000-0000-4000-8000-000000000000/check')).statusCode, 404)

    assert.equal((await users[1].tab.req('POST', '/api/endpoints/not-a-uuid/check')).statusCode, 400)
    mock.restoreAll()
    holdChecks()

    const fresh = await usersWithMonitors(2)

    assert.deepEqual((await burst(fresh, LIMITS.manualChecksInFlight)).codes, { 201: LIMITS.manualChecksInFlight })
  })
})
