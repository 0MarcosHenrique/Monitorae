/**
 * Integração real: Fastify (buildApp) + Postgres e Redis DESCARTÁVEIS.
 * Cobre sessões, cookies, CSRF, CORS/Origin e isolamento entre usuários.
 * O que depende de navegador (envio real do cookie, SameSite no browser) NÃO é coberto aqui:
 * ver docs/manual-browser-validation.md.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import type { FastifyInstance } from 'fastify'
import Redis from 'ioredis'
import { assertDisposableDatabase, dockerAvailable, startTestInfra, TestInfra } from './helpers/testInfra'

const ORIGIN = 'http://localhost:3000'
const EVIL = 'https://evil.example.com'
const TTL = 3600
const SESSION_COOKIE = 'monitorae_session'
const CSRF_COOKIE = 'monitorae_csrf'
const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'

let infra: TestInfra
let app: FastifyInstance
let rawRedis: Redis
let prismaClient: typeof import('../src/lib/prisma').prisma
let closeQueue: () => Promise<void>

type Options = { body?: unknown; csrf?: boolean | string; origin?: string | null; headers?: Record<string, string>; context?: string | null }

// Rotas que NÃO exigem X-Auth-Context (é por elas que o contexto é emitido/descoberto).
const CONTEXT_EXEMPT = /^\/api\/auth\/(login|register|csrf|me)(\?|$)/

class Client {
  jar = new Map<string, string>()
  csrfToken = ''
  // Como o frontend: guarda o contexto devolvido por register/login//me e o envia nas demais rotas.
  contextId: string | null = null

  async request(method: string, url: string, { body, csrf = true, origin = ORIGIN, headers = {}, context }: Options = {}) {
    const requestHeaders: Record<string, string> = { ...headers }
    const sentContext = context === undefined ? (CONTEXT_EXEMPT.test(url) ? null : this.contextId) : context

    if (sentContext) requestHeaders['x-auth-context'] = sentContext

    if (origin) requestHeaders.origin = origin
    if (this.jar.size) requestHeaders.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
    if (typeof csrf === 'string') requestHeaders['x-csrf-token'] = csrf
    else if (csrf && this.csrfToken) requestHeaders['x-csrf-token'] = this.csrfToken

    const response = await app.inject({ method: method as 'GET', url, headers: requestHeaders, payload: body as object | undefined })

    for (const cookie of response.cookies) {
      if (cookie.value === '' || cookie.maxAge === 0) this.jar.delete(cookie.name)
      else this.jar.set(cookie.name, cookie.value)
    }

    if (response.statusCode < 300 && /^\/api\/auth\/(login|register|me)(\?|$)/.test(url)) {
      this.contextId = response.json().data?.contextId ?? this.contextId
    } else if (response.statusCode < 300 && url.startsWith('/api/auth/logout')) {
      this.contextId = null
    }

    return response
  }

  async fetchCsrf() {
    const response = await this.request('GET', '/api/auth/csrf', { csrf: false })
    this.csrfToken = response.json().data.csrfToken
    return response
  }

  get sessionId() {
    return this.jar.get(SESSION_COOKIE)
  }
}

let counter = 0
const newEmail = () => `user${++counter}-${Date.now()}@example.test`
const PASSWORD = 'correct horse battery'

const register = async (client = new Client()) => {
  await client.fetchCsrf()
  const email = newEmail()
  const response = await client.request('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Test User' } })
  assert.equal(response.statusCode, 201)
  await client.fetchCsrf()
  return { client, email, user: response.json().data.user as { id: string } }
}

const endpointPayload = (name = 'My endpoint') => ({ name, url: 'https://api.example.com/health', interval: 60 })

const setCookies = (response: { headers: Record<string, unknown> }) => [response.headers['set-cookie'] ?? []].flat() as string[]

const sessionKeys = () => rawRedis.keys('monitorae:session:*')

before(async () => {
  if (skip) return

  infra = await startTestInfra()
  assertDisposableDatabase(infra.databaseUrl)

  // Ambiente do próprio processo de teste (cada arquivo roda isolado): configura ANTES de importar a aplicação.
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: infra.databaseUrl,
    REDIS_URL: infra.redisUrl,
    AUTH_TOKEN_SECRET: infra.authSecret,
    AUTH_TOKEN_TTL_SECONDS: String(TTL),
    CORS_ORIGINS: ORIGIN,
  })

  rawRedis = new Redis({ host: '127.0.0.1', port: infra.redisPort, password: infra.redisPassword })
  prismaClient = (await import('../src/lib/prisma')).prisma
  closeQueue = async () => {
    await (await import('../src/workers/healthCheckQueue')).healthCheckQueue.close()
  }

  const { buildApp } = await import('../src/app')
  app = await buildApp({ logger: false })
  await app.ready()
})

after(async () => {
  if (skip) return

  await app?.close().catch(() => undefined)
  await closeQueue?.().catch(() => undefined)
  ;(await import('../src/services/healthCheckRunner')).closeStatusPublisher()
  await prismaClient?.$disconnect().catch(() => undefined)
  rawRedis?.disconnect()
  infra?.cleanup()
})

describe('sessions', { skip }, () => {
  it('register opens a session with a hardened HttpOnly cookie and no token in the body', async () => {
    const client = new Client()
    await client.fetchCsrf()
    const response = await client.request('POST', '/api/auth/register', { body: { email: newEmail(), password: PASSWORD, name: 'Reg' } })
    const setCookie = setCookies(response).join('\n')
    const sessionCookie = setCookies(response).find((c) => c.startsWith(`${SESSION_COOKIE}=`)) as string

    assert.equal(response.statusCode, 201)
    assert.match(sessionCookie, /HttpOnly/i)
    assert.match(sessionCookie, /SameSite=Strict/i)
    assert.match(sessionCookie, /Path=\//)
    assert.match(sessionCookie, new RegExp(`Max-Age=${TTL}`))
    assert.doesNotMatch(sessionCookie, /Domain=/i)
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.deepEqual(Object.keys(response.json().data), ['user', 'contextId'])
    assert.ok(!/passwordHash|token|session/i.test(JSON.stringify(response.json())))
    assert.ok(setCookie.length > 0)
  })

  it('stores only the hash of the session id in Redis, with an absolute TTL', async () => {
    const { client, user } = await register()
    const key = `monitorae:session:${createHash('sha256').update(client.sessionId as string).digest('hex')}`

    assert.equal(await rawRedis.exists(key), 1)
    for (const stored of await sessionKeys()) assert.ok(!stored.includes(client.sessionId as string))

    const value = JSON.parse((await rawRedis.get(key)) as string)
    assert.deepEqual(Object.keys(value).sort(), ['createdAt', 'expiresAt', 'userId'])
    assert.equal(value.userId, user.id)

    const ttlBefore = await rawRedis.ttl(key)
    assert.ok(ttlBefore > 0 && ttlBefore <= TTL)
    await client.request('GET', '/api/auth/me')
    await client.request('GET', '/api/endpoints')
    assert.ok((await rawRedis.ttl(key)) <= ttlBefore, 'TTL must not be renewed by use')
  })

  it('/me returns the user only with a valid session', async () => {
    const { client, email } = await register()
    const me = await client.request('GET', '/api/auth/me')

    assert.equal(me.statusCode, 200)
    assert.equal(me.json().data.user.email, email)
    assert.equal((await new Client().request('GET', '/api/auth/me')).statusCode, 401)
  })

  it('rejects tampered, malformed and unknown session cookies', async () => {
    const { client } = await register()
    const id = client.sessionId as string
    const attempts = [`${id.slice(0, -1)}${id.endsWith('A') ? 'B' : 'A'}`, 'short', '../../etc', `${id}extra`, 'A'.repeat(43)]

    for (const value of attempts) {
      const attacker = new Client()
      attacker.jar.set(SESSION_COOKIE, value)
      assert.equal((await attacker.request('GET', '/api/auth/me')).statusCode, 401, value)
    }
  })

  it('no longer accepts Authorization: Bearer', async () => {
    const response = await new Client().request('GET', '/api/endpoints', { headers: { authorization: 'Bearer abc.def' } })

    assert.equal(response.statusCode, 401)
  })

  it('logout revokes the session on the server and clears the cookie; replay fails', async () => {
    const { client } = await register()
    const stolen = client.sessionId as string
    const response = await client.request('POST', '/api/auth/logout')

    assert.equal(response.statusCode, 200)
    assert.equal(client.sessionId, undefined)
    assert.match(String(setCookies(response).find((c) => c.startsWith(`${SESSION_COOKIE}=`))), /Max-Age=0|Expires=/i)

    const replay = new Client()
    replay.jar.set(SESSION_COOKIE, stolen)
    assert.equal((await replay.request('GET', '/api/auth/me')).statusCode, 401)
  })

  it('logout is idempotent without a session (needs CSRF, like any unsafe request)', async () => {
    const client = new Client()
    await client.fetchCsrf()

    assert.equal((await client.request('POST', '/api/auth/logout')).statusCode, 200)
    assert.equal((await client.request('POST', '/api/auth/logout', { csrf: false })).statusCode, 403)
  })

  it('session expires on its own (absolute expiry)', async () => {
    const { client } = await register()
    const key = `monitorae:session:${createHash('sha256').update(client.sessionId as string).digest('hex')}`

    await rawRedis.expire(key, 1)
    await new Promise((resolve) => setTimeout(resolve, 1500))

    assert.equal((await client.request('GET', '/api/auth/me')).statusCode, 401)
  })

  it('a user deleted from the database loses access and the session is revoked', async () => {
    const { client, user } = await register()
    await prismaClient.user.delete({ where: { id: user.id } })

    assert.equal((await client.request('GET', '/api/auth/me')).statusCode, 401)
    assert.equal((await client.request('GET', '/api/endpoints')).statusCode, 401)
    assert.equal((await sessionKeys()).filter((key) => key.endsWith(createHash('sha256').update(client.sessionId ?? '').digest('hex'))).length, 0)
  })

  it('supports concurrent sessions; login issues a new id and discards the previous one of that browser', async () => {
    const { client: first, email } = await register()
    const second = new Client()
    await second.fetchCsrf()
    const login = await second.request('POST', '/api/auth/login', { body: { email, password: PASSWORD } })
    assert.equal(login.statusCode, 200)
    assert.notEqual(second.sessionId, first.sessionId)

    assert.equal((await first.request('GET', '/api/auth/me')).statusCode, 200)
    assert.equal((await second.request('GET', '/api/auth/me')).statusCode, 200)

    await second.request('POST', '/api/auth/logout', { csrf: (await second.fetchCsrf(), second.csrfToken) })
    assert.equal((await first.request('GET', '/api/auth/me')).statusCode, 200)

    // Re-login no mesmo navegador: o id antigo deixa de valer.
    const oldId = first.sessionId as string
    await first.fetchCsrf()
    await first.request('POST', '/api/auth/login', { body: { email, password: PASSWORD } })
    assert.notEqual(first.sessionId, oldId)
    const replay = new Client()
    replay.jar.set(SESSION_COOKIE, oldId)
    assert.equal((await replay.request('GET', '/api/auth/me')).statusCode, 401)
  })

  it('login failures stay generic', async () => {
    const { email } = await register()
    const client = new Client()
    await client.fetchCsrf()
    const wrongPassword = await client.request('POST', '/api/auth/login', { body: { email, password: 'wrong password!' } })
    const unknown = await client.request('POST', '/api/auth/login', { body: { email: newEmail(), password: PASSWORD } })

    assert.equal(wrongPassword.statusCode, 401)
    assert.deepEqual(wrongPassword.json(), unknown.json())
    assert.equal(client.sessionId, undefined)
  })
})

describe('CSRF, Origin and CORS', { skip }, () => {
  it('rejects unsafe requests without a CSRF token, including login and register', async () => {
    const client = new Client()
    await client.fetchCsrf()
    const { email } = await register()

    for (const [url, body] of [
      ['/api/auth/login', { email, password: PASSWORD }],
      ['/api/auth/register', { email: newEmail(), password: PASSWORD }],
      ['/api/auth/logout', undefined],
    ] as const) {
      const response = await client.request('POST', url, { body, csrf: false })
      assert.equal(response.statusCode, 403, url)
      assert.deepEqual(response.json(), { success: false, data: null, error: 'Invalid or missing CSRF token' })
    }

    assert.equal(client.sessionId, undefined)
  })

  it('rejects invalid and malformed CSRF tokens', async () => {
    const client = new Client()
    await client.fetchCsrf()

    for (const token of ['garbage', `${client.csrfToken}x`, '']) {
      const response = await client.request('POST', '/api/auth/logout', { csrf: token })
      assert.equal(response.statusCode, 403, token)
    }
  })

  it('rejects a CSRF token from another browser context', async () => {
    const victim = new Client()
    await victim.fetchCsrf()
    const attacker = new Client()
    await attacker.fetchCsrf()

    assert.equal((await victim.request('POST', '/api/auth/logout', { csrf: attacker.csrfToken })).statusCode, 403)
  })

  it('binds the token to the session context: a token from before login is invalid after it', async () => {
    const { client, email } = await register(new Client())
    const loggedOutClient = new Client()
    await loggedOutClient.fetchCsrf()
    const anonymousToken = loggedOutClient.csrfToken

    loggedOutClient.jar.set(SESSION_COOKIE, client.sessionId as string)
    assert.equal((await loggedOutClient.request('POST', '/api/endpoints', { csrf: anonymousToken, body: endpointPayload() })).statusCode, 403)

    const second = new Client()
    await second.fetchCsrf()
    const stale = second.csrfToken
    await second.request('POST', '/api/auth/login', { body: { email, password: PASSWORD } })
    assert.equal((await second.request('POST', '/api/auth/logout', { csrf: stale })).statusCode, 403)
    assert.ok(second.sessionId, 'failed logout must not drop the session')
  })

  it('does not accept the token in the body or query string', async () => {
    const client = new Client()
    await client.fetchCsrf()

    const response = await client.request('POST', `/api/auth/logout?_csrf=${client.csrfToken}`, { csrf: false, body: { _csrf: client.csrfToken } })
    assert.equal(response.statusCode, 403)
  })

  it('protects all unsafe endpoint routes', async () => {
    const { client } = await register()
    const created = await client.request('POST', '/api/endpoints', { body: endpointPayload() })
    const id = created.json().data.id as string

    for (const [method, url, body] of [
      ['POST', '/api/endpoints', endpointPayload()],
      ['PUT', `/api/endpoints/${id}`, { name: 'Renamed' }],
      ['DELETE', `/api/endpoints/${id}`, undefined],
      ['POST', `/api/endpoints/${id}/check`, undefined],
    ] as const) {
      assert.equal((await client.request(method, url, { body, csrf: false })).statusCode, 403, `${method} ${url}`)
    }

    assert.equal((await client.request('GET', '/api/endpoints')).statusCode, 200)
  })

  it('rejects unsafe requests from an unlisted Origin even with a valid token', async () => {
    const { client } = await register()

    for (const origin of [EVIL, 'null', 'http://localhost:3001', `${ORIGIN}.evil.com`]) {
      assert.equal((await client.request('POST', '/api/endpoints', { origin, body: endpointPayload() })).statusCode, 403, origin)
    }
  })

  it('does not issue CSRF tokens to an unlisted Origin', async () => {
    const client = new Client()
    const response = await client.request('GET', '/api/auth/csrf', { origin: EVIL, csrf: false })

    assert.equal(response.statusCode, 403)
    assert.equal(client.jar.has(CSRF_COOKIE), false)
    assert.equal(response.headers['access-control-allow-origin'], undefined)
  })

  it('CORS allows only listed origins, with credentials, and never a wildcard', async () => {
    const ok = await new Client().request('GET', '/api/auth/csrf', { csrf: false })
    assert.equal(ok.headers['access-control-allow-origin'], ORIGIN)
    assert.equal(ok.headers['access-control-allow-credentials'], 'true')

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/endpoints',
      headers: { origin: ORIGIN, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type,x-csrf-token' },
    })
    assert.equal(preflight.statusCode, 204)
    assert.equal(preflight.headers['access-control-allow-origin'], ORIGIN)
    assert.match(String(preflight.headers['access-control-allow-headers']).toLowerCase(), /x-csrf-token/)

    const denied = await app.inject({
      method: 'OPTIONS',
      url: '/api/endpoints',
      headers: { origin: EVIL, 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-csrf-token' },
    })
    assert.equal(denied.headers['access-control-allow-origin'], undefined)
  })

  it('CSRF secret cookie is HttpOnly and SameSite=Strict', async () => {
    const response = await new Client().fetchCsrf()
    const cookie = setCookies(response).find((c) => c.startsWith(`${CSRF_COOKIE}=`)) as string

    assert.match(cookie, /HttpOnly/i)
    assert.match(cookie, /SameSite=Strict/i)
    assert.equal(response.headers['cache-control'], 'no-store')
  })
})

describe('user isolation (A vs B)', { skip }, () => {
  it('requires a session on every endpoint route', async () => {
    const anonymous = new Client()
    const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'

    for (const [method, url] of [
      ['GET', '/api/endpoints'],
      ['GET', `/api/endpoints/${id}`],
      ['POST', '/api/endpoints'],
      ['PUT', `/api/endpoints/${id}`],
      ['DELETE', `/api/endpoints/${id}`],
      ['POST', `/api/endpoints/${id}/check`],
    ]) {
      await anonymous.fetchCsrf()
      assert.equal((await anonymous.request(method, url, { body: method === 'GET' ? undefined : endpointPayload() })).statusCode, 401, `${method} ${url}`)
    }
  })

  it('B cannot list, read, update, delete or check A\'s endpoint, and A\'s data stays intact', async () => {
    const { client: a } = await register()
    const { client: b } = await register()
    const created = await a.request('POST', '/api/endpoints', { body: endpointPayload('A private') })
    const id = created.json().data.id as string

    assert.equal(created.statusCode, 201)
    assert.deepEqual((await b.request('GET', '/api/endpoints')).json().data, [])
    assert.equal((await b.request('GET', `/api/endpoints/${id}`)).statusCode, 404)
    assert.equal((await b.request('PUT', `/api/endpoints/${id}`, { body: { name: 'hijacked' } })).statusCode, 404)
    assert.equal((await b.request('DELETE', `/api/endpoints/${id}`)).statusCode, 404)
    assert.equal((await b.request('POST', `/api/endpoints/${id}/check`)).statusCode, 404)

    const after = (await a.request('GET', `/api/endpoints/${id}`)).json().data
    assert.equal(after.name, 'A private')
    assert.equal(after.isActive, true)
    assert.equal((await a.request('GET', '/api/endpoints')).json().data.length, 1)
  })

  it('ignores client-supplied userId/isActive (mass assignment) on create and update', async () => {
    const { client: a, user: userA } = await register()
    const { client: b, user: userB } = await register()

    const created = await a.request('POST', '/api/endpoints', { body: { ...endpointPayload(), userId: userB.id } })
    const id = created.json().data.id as string
    assert.equal(created.json().data.userId, userA.id)

    await a.request('PUT', `/api/endpoints/${id}`, { body: { name: 'Renamed', userId: userB.id, isActive: false } })
    const row = await prismaClient.endpoint.findUniqueOrThrow({ where: { id } })
    assert.equal(row.userId, userA.id)
    assert.equal(row.isActive, true)
    assert.equal(row.name, 'Renamed')
    assert.deepEqual((await b.request('GET', '/api/endpoints')).json().data, [])
  })

  it('deleting is soft, owner-only and not repeatable', async () => {
    const { client: a } = await register()
    const id = (await a.request('POST', '/api/endpoints', { body: endpointPayload() })).json().data.id as string

    assert.equal((await a.request('DELETE', `/api/endpoints/${id}`)).statusCode, 200)
    assert.equal((await a.request('DELETE', `/api/endpoints/${id}`)).statusCode, 404)
    assert.equal((await a.request('PUT', `/api/endpoints/${id}`, { body: { name: 'zombie' } })).statusCode, 404)
    assert.equal((await prismaClient.endpoint.findUniqueOrThrow({ where: { id } })).isActive, false)
  })

  it('switching accounts in the same browser never exposes the previous account', async () => {
    const { client, email: emailA } = await register()
    await client.request('POST', '/api/endpoints', { body: endpointPayload('only A') })
    const second = await register(new Client())
    const browser = new Client()

    await browser.fetchCsrf()
    await browser.request('POST', '/api/auth/login', { body: { email: emailA, password: PASSWORD } })
    assert.equal((await browser.request('GET', '/api/endpoints')).json().data.length, 1)

    await browser.fetchCsrf()
    await browser.request('POST', '/api/auth/logout')
    await browser.fetchCsrf()
    const { email: emailB } = { email: (await prismaClient.user.findUniqueOrThrow({ where: { id: second.user.id } })).email }
    await browser.request('POST', '/api/auth/login', { body: { email: emailB, password: PASSWORD } })
    assert.deepEqual((await browser.request('GET', '/api/endpoints')).json().data, [])
  })
})

// Deve ser o ÚLTIMO bloco: derruba o Redis descartável.
describe('Redis outage (fail closed)', { skip }, () => {
  it('denies access with 503 and never authorises from stale state', async () => {
    const { client, email } = await register()
    assert.equal((await client.request('GET', '/api/auth/me')).statusCode, 200)

    infra.stopRedis()
    await new Promise((resolve) => setTimeout(resolve, 500))

    const me = await client.request('GET', '/api/auth/me')
    const list = await client.request('GET', '/api/endpoints')
    assert.equal(me.statusCode, 503)
    assert.equal(list.statusCode, 503)
    assert.ok(!JSON.stringify([me.json(), list.json()]).includes('"success":true'))

    const fresh = new Client()
    const csrf = await fresh.request('GET', '/api/auth/csrf', { csrf: false })
    fresh.csrfToken = csrf.json().data.csrfToken
    const login = await fresh.request('POST', '/api/auth/login', { body: { email, password: PASSWORD } })
    assert.equal(login.statusCode, 503)
    assert.equal(fresh.sessionId, undefined)
  })
})
