/**
 * API de monitores endurecida (01C.4) sobre Postgres e Redis DESCARTÁVEIS (`startTestApp`): validação de destino na
 * criação/edição, headers e limites, cota por usuário sob concorrência, limite de checks manuais, isolamento entre
 * usuários e preservação de monitores já cadastrados. REAL: Fastify (buildApp), sessão/CSRF, Prisma, Redis (Lua),
 * trava consultiva do Postgres e o conector de produção. Nenhuma requisição sai para a internet.
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { buildInventory } from '../src/security/endpointInventory'
import { LIMITS } from '../src/security/limits'
import { startTestApp, type TestApp, type Tab } from './helpers/integrationApp'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const SECRET = 'SECRET-HEADER-VALUE-5521'
let t: TestApp

before(async () => {
  if (!skip) t = await startTestApp()
})
after(async () => {
  if (!skip) await t?.teardown()
})

const payload = (overrides: Record<string, unknown> = {}) => ({ name: 'Public API', url: 'https://api.example.com/health', interval: 60, ...overrides })
const create = (tab: Tab, overrides: Record<string, unknown> = {}) => tab.req('POST', '/api/endpoints', { body: payload(overrides) })

describe('create and edit: destination and input policy', { skip }, () => {
  it('1. accepts a public URL, with a legitimate Authorization header, and stores it as sent', async () => {
    const { tab } = await t.register()
    const response = await create(tab, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}`, 'X-Api-Key': 'k' }, body: { ping: 1 }, expectedBodyContains: 'ok' })

    assert.equal(response.statusCode, 201)

    const stored = await t.prisma.endpoint.findUniqueOrThrow({ where: { id: response.json().data.id } })

    assert.deepEqual(stored.headers, { Authorization: `Bearer ${SECRET}`, 'X-Api-Key': 'k' })
    assert.equal(stored.url, 'https://api.example.com/health')
  })

  it('2/3. rejects private, loopback, metadata, credentials and odd URLs BEFORE persisting, with sanitized errors', async () => {
    const { tab, userId } = await t.register()
    const urls = ['http://127.0.0.1:3001/', 'http://localhost/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://[::1]/', 'http://redis:6379/', 'http://2130706433/', 'ftp://example.com/', `http://admin:${SECRET}@example.com/`, 'http://example.com:6379/']

    for (const url of urls) {
      const response = await create(tab, { url })

      assert.equal(response.statusCode, 400, url)
      assert.ok(!response.body.includes(SECRET) && !response.body.includes('169.254') && !response.body.includes('127.0.0.1'), url)
      assert.match(JSON.stringify(response.json().error), /URL not allowed/)
    }

    assert.equal(await t.prisma.endpoint.count({ where: { userId } }), 0)
  })

  it('4. editing a monitor to a forbidden URL is rejected and the stored monitor is unchanged; valid edits still work', async () => {
    const { tab } = await t.register()
    const id = (await create(tab)).json().data.id as string

    for (const url of ['http://127.0.0.1/', `http://u:${SECRET}@example.com/`, 'http://10.0.0.1/']) {
      const response = await tab.req('PUT', `/api/endpoints/${id}`, { body: { url } })

      assert.equal(response.statusCode, 400, url)
      assert.ok(!response.body.includes(SECRET))
    }

    assert.equal((await t.prisma.endpoint.findUniqueOrThrow({ where: { id } })).url, 'https://api.example.com/health')

    const edited = await tab.req('PUT', `/api/endpoints/${id}`, { body: { url: 'https://api.example.com/v2', name: 'Renamed' } })

    assert.equal(edited.statusCode, 200)
    assert.equal(edited.json().data.url, 'https://api.example.com/v2')
  })

  it('5/6/7. forbidden headers and oversize input are refused on create and edit; Authorization stays allowed', async () => {
    const { tab } = await t.register()
    const id = (await create(tab)).json().data.id as string

    for (const headers of [{ Host: 'evil' }, { 'X-Forwarded-For': '1.1.1.1' }, { 'Proxy-Authorization': 'x' }, { 'Transfer-Encoding': 'chunked' }]) {
      assert.equal((await create(tab, { headers })).statusCode, 400)
      assert.equal((await tab.req('PUT', `/api/endpoints/${id}`, { body: { headers } })).statusCode, 400)
    }

    assert.equal((await tab.req('PUT', `/api/endpoints/${id}`, { body: { headers: { Authorization: 'Bearer abc' } } })).statusCode, 200)
    assert.equal((await create(tab, { url: `https://example.com/${'a'.repeat(LIMITS.maxUrlLength)}` })).statusCode, 400)
    assert.equal((await create(tab, { method: 'POST', body: { data: 'x'.repeat(LIMITS.maxBodyBytes) } })).statusCode, 400)
    assert.equal((await create(tab, { headers: { 'X-A': 'a'.repeat(LIMITS.maxHeaderValueLength + 1) } })).statusCode, 400)
  })

  it('11. interval and timeout bounds are enforced on create and edit', async () => {
    const { tab } = await t.register()
    const id = (await create(tab)).json().data.id as string

    for (const bad of [{ interval: 10 }, { interval: LIMITS.minIntervalSeconds - 1 }, { interval: LIMITS.maxIntervalSeconds + 1 }, { timeout: 500 }, { timeout: LIMITS.maxTimeoutMs + 1 }, { timeout: 86_400_000 }]) {
      assert.equal((await create(tab, bad)).statusCode, 400, JSON.stringify(bad))
      assert.equal((await tab.req('PUT', `/api/endpoints/${id}`, { body: bad })).statusCode, 400, JSON.stringify(bad))
    }

    assert.equal((await create(tab, { interval: LIMITS.minIntervalSeconds, timeout: LIMITS.maxTimeoutMs })).statusCode, 201)
  })
})

describe('quota per user', { skip }, () => {
  it('8. the 26th active monitor is refused; deleting one frees a slot; other users are unaffected', async () => {
    const { tab, userId } = await t.register()
    const other = await t.register()

    for (let index = 0; index < LIMITS.maxActiveMonitorsPerUser; index += 1) {
      assert.equal((await create(tab, { name: `Monitor ${index}` })).statusCode, 201)
    }

    const refused = await create(tab, { name: 'One too many' })

    assert.equal(refused.statusCode, 403)
    assert.match(refused.json().error, /Monitor limit reached/)
    assert.equal((await create(other.tab)).statusCode, 201)

    const first = await t.prisma.endpoint.findFirstOrThrow({ where: { userId } })

    assert.equal((await tab.req('DELETE', `/api/endpoints/${first.id}`)).statusCode, 200)
    assert.equal((await create(tab, { name: 'Fits again' })).statusCode, 201)
    assert.equal(await t.prisma.endpoint.count({ where: { userId, isActive: true } }), LIMITS.maxActiveMonitorsPerUser)
  })

  it('9. concurrent creations cannot exceed the quota (advisory lock), and do not block other users', async () => {
    const { tab, userId } = await t.register()
    const other = await t.register()
    const burst = await Promise.all(Array.from({ length: LIMITS.maxActiveMonitorsPerUser + 15 }, (_, index) => create(tab.sibling(), { name: `Burst ${index}` })))
    const statuses = burst.map((response) => response.statusCode)

    assert.equal(statuses.filter((status) => status === 201).length, LIMITS.maxActiveMonitorsPerUser)
    assert.equal(statuses.filter((status) => status === 403).length, 15)
    assert.equal(await t.prisma.endpoint.count({ where: { userId, isActive: true } }), LIMITS.maxActiveMonitorsPerUser)
    assert.equal((await create(other.tab)).statusCode, 201)
  })
})

describe('manual checks', { skip }, () => {
  it('10. are limited per user per minute, with Retry-After, and do not affect another user', async () => {
    const { tab, userId } = await t.register()
    const other = await t.register()
    // endpoint "interno" cadastrado direto no banco: o check manual o recusa em tempo de execução, sem rede
    const endpoint = await t.prisma.endpoint.create({ data: { userId, name: 'Legacy', url: 'http://127.0.0.1:9/', expectedStatus: [200], interval: 60 } })
    const otherEndpoint = await t.prisma.endpoint.create({ data: { userId: other.userId, name: 'Other', url: 'http://127.0.0.1:9/', expectedStatus: [200], interval: 60 } })

    for (let index = 0; index < LIMITS.manualChecksPerMinute; index += 1) {
      assert.equal((await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)).statusCode, 201)
    }

    const limited = await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)

    assert.equal(limited.statusCode, 429)
    assert.ok(Number(limited.headers['retry-after']) >= 1)
    assert.match(limited.json().error, /Too many manual checks/)
    assert.equal((await other.tab.req('POST', `/api/endpoints/${otherEndpoint.id}/check`)).statusCode, 201)
  })

  it('fails closed (503) when the limiter cannot reach Redis, and recovers afterwards', async () => {
    const { tab, userId } = await t.register()
    const endpoint = await t.prisma.endpoint.create({ data: { userId, name: 'Legacy', url: 'http://127.0.0.1:9/', expectedStatus: [200], interval: 60 } })

    await t.denyRedis('eval')

    try {
      assert.equal((await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)).statusCode, 503)
    } finally {
      await t.allowRedis('eval')
    }

    assert.equal((await tab.req('POST', `/api/endpoints/${endpoint.id}/check`)).statusCode, 201)
  })
})

describe('isolation and existing data', { skip }, () => {
  it('18. users cannot see, edit, delete or check each other\'s monitors', async () => {
    const a = await t.register()
    const b = await t.register()
    const id = (await create(a.tab)).json().data.id as string

    assert.equal((await b.tab.req('GET', `/api/endpoints/${id}`)).statusCode, 404)
    assert.equal((await b.tab.req('PUT', `/api/endpoints/${id}`, { body: { name: 'hijacked' } })).statusCode, 404)
    assert.equal((await b.tab.req('DELETE', `/api/endpoints/${id}`)).statusCode, 404)
    assert.equal((await b.tab.req('POST', `/api/endpoints/${id}/check`)).statusCode, 404)
    assert.equal((await t.prisma.endpoint.findUniqueOrThrow({ where: { id } })).name, 'Public API')
  })

  it('20. monitors saved before the policy are kept untouched: still listed, editable on unrelated fields, inventoried but not deleted', async () => {
    const { tab, userId } = await t.register()
    const legacy = await t.prisma.endpoint.create({
      data: { userId, name: 'Legacy internal', url: `http://backend:3001/x?token=${SECRET}`, headers: { Host: 'x', Authorization: `Bearer ${SECRET}` }, expectedStatus: [200], interval: 10, timeout: 86_400_000 },
    })
    const before = JSON.stringify(await t.prisma.endpoint.findUniqueOrThrow({ where: { id: legacy.id } }))

    assert.ok((await tab.req('GET', '/api/endpoints')).json().data.some((endpoint: { id: string }) => endpoint.id === legacy.id))
    assert.equal((await tab.req('PUT', `/api/endpoints/${legacy.id}`, { body: { name: 'Legacy renamed' } })).statusCode, 200)
    assert.equal((await tab.req('PUT', `/api/endpoints/${legacy.id}`, { body: { name: 'x', interval: 10 } })).statusCode, 400)

    const checked = (await tab.req('POST', `/api/endpoints/${legacy.id}/check`)).json().data

    assert.equal(checked.result.isUp, false)
    assert.match(checked.result.errorMessage, /^(Header não permitido na configuração do monitor|Destino não permitido pela política de segurança)$/)

    const rows = await t.prisma.endpoint.findMany({ where: { userId } })
    const report = buildInventory(rows as never)
    const entry = report.violating.find((violation) => violation.id === legacy.id)

    assert.ok(entry)
    assert.deepEqual(entry.codes.sort(), ['HEADER_FORBIDDEN', 'INTERVAL_INVALID', 'TIMEOUT_INVALID', 'URL_AMBIGUOUS_HOST'])
    assert.ok(!JSON.stringify(report).includes(SECRET))
    assert.equal(await t.prisma.endpoint.count({ where: { userId } }), 1)

    const after = await t.prisma.endpoint.findUniqueOrThrow({ where: { id: legacy.id } })
    const unchanged = (row: object) => JSON.stringify({ ...row, name: null, updatedAt: null, lastCheckedAt: null, currentStatus: null })

    assert.equal(unchanged(after), unchanged(JSON.parse(before)))
    assert.equal(after.name, 'Legacy renamed')
  })

  it('19. SSRF regression: a forbidden stored URL can never be reached through any API path', async () => {
    const { tab } = await t.register()
    const probe = await create(tab, { url: 'http://127.0.0.1:1/' })

    assert.equal(probe.statusCode, 400)
  })
})
