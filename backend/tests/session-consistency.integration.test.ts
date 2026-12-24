/**
 * Integração real (Fastify + Postgres/Redis descartáveis) para a 01B.2:
 * substituição atômica de sessões, falhas parciais e precondição de contexto (consistência entre "abas").
 * "Abas" aqui são clientes HTTP com cookies compartilhados: NÃO são testes de navegador.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { dockerAvailable } from './helpers/testInfra'
import { ORIGIN, PASSWORD, setSessionCookies, startTestApp, SESSION_COOKIE, Tab, TestApp } from './helpers/integrationApp'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
let t: TestApp

before(async () => {
  if (!skip) t = await startTestApp()
})
after(async () => {
  if (!skip) await t?.teardown()
})

const endpointPayload = (name = 'Monitor') => ({ name, url: 'http://127.0.0.1:9/health', interval: 60 })
const sessionKey = (sessionId: string) => `monitorae:session:${createHash('sha256').update(sessionId).digest('hex')}`
const isValid = async (sessionId: string) => (await new Tab(t.app, new Map([[SESSION_COOKIE, sessionId]])).req('GET', '/api/auth/me', { context: null })).statusCode === 200

describe('F-1: session replacement fails safe', { skip }, () => {
  it('login: if the previous session cannot be revoked, answers 503, issues no cookie and changes nothing', async () => {
    const { tab, email } = await t.register()
    const old = tab.sessionId as string
    const keysBefore = await t.sessionKeyCount()

    await t.denyRedis('del')
    let response
    try {
      await tab.fetchCsrf()
      response = await tab.req('POST', '/api/auth/login', { body: { email, password: PASSWORD }, context: null })
    } finally {
      await t.allowRedis('del')
    }

    assert.equal(response.statusCode, 503)
    assert.deepEqual(response.json(), { success: false, data: null, error: 'Service unavailable' })
    assert.equal(setSessionCookies(response).length, 0, 'no new session cookie')
    assert.equal(tab.sessionId, old, 'the browser keeps its previous cookie')
    assert.equal(await t.sessionKeyCount(), keysBefore, 'no orphan session was left behind')
    assert.equal(await isValid(old), true, 'the previous session is untouched and still usable')

    // Recuperação: com o Redis normal o mesmo login funciona e substitui a sessão.
    assert.equal((await t.login(tab, email)).statusCode, 200)
    assert.notEqual(tab.sessionId, old)
    assert.equal(await isValid(old), false)
  })

  it('register with a previous session in the browser: revocation failure -> 503, no cookie, user kept for login', async () => {
    const { tab } = await t.register()
    const old = tab.sessionId as string
    const email = `partial-${Date.now()}@example.test`

    await t.denyRedis('del')
    let response
    try {
      await tab.fetchCsrf()
      response = await tab.req('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Partial' }, context: null })
    } finally {
      await t.allowRedis('del')
    }

    assert.equal(response.statusCode, 503)
    assert.equal(setSessionCookies(response).length, 0)
    assert.equal(tab.sessionId, old)
    assert.equal(await isValid(old), true)
    assert.equal(await t.prisma.user.count({ where: { email } }), 1, 'the account was persisted before the session step')

    // Recuperação por login, sem duplicar o cadastro.
    const fresh = t.newTab()
    assert.equal((await t.login(fresh, email)).statusCode, 200)
    assert.equal(await t.prisma.user.count({ where: { email } }), 1)
  })

  it('register: session creation failure after the user was persisted -> 503; login recovers; re-register answers 409 (no duplicate)', async () => {
    const tab = t.newTab()
    const email = `partial2-${Date.now()}@example.test`
    const keysBefore = await t.sessionKeyCount()

    await t.denyRedis('set')
    let response
    try {
      await tab.fetchCsrf()
      response = await tab.req('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Partial Two' } })
    } finally {
      await t.allowRedis('set')
    }

    assert.equal(response.statusCode, 503)
    assert.equal(setSessionCookies(response).length, 0, 'never a cookie for a session whose creation was not confirmed')
    assert.equal(tab.sessionId, undefined)
    assert.equal(await t.sessionKeyCount(), keysBefore)
    assert.equal(await t.prisma.user.count({ where: { email } }), 1, 'registration is NOT rolled back')

    await tab.fetchCsrf()
    const again = await tab.req('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Partial Two' } })
    assert.equal(again.statusCode, 409)
    assert.equal(await t.prisma.user.count({ where: { email } }), 1)

    assert.equal((await t.login(tab, email)).statusCode, 200)
    assert.ok(tab.sessionId)
    assert.equal((await tab.req('GET', '/api/auth/me')).statusCode, 200)
  })

  it('login: creation failure without a previous session -> 503, no cookie, no key', async () => {
    const { email } = await t.register()
    const tab = t.newTab()
    const keysBefore = await t.sessionKeyCount()

    await t.denyRedis('set')
    let response
    try {
      await tab.fetchCsrf()
      response = await tab.req('POST', '/api/auth/login', { body: { email, password: PASSWORD } })
    } finally {
      await t.allowRedis('set')
    }

    assert.equal(response.statusCode, 503)
    assert.equal(setSessionCookies(response).length, 0)
    assert.equal(await t.sessionKeyCount(), keysBefore)
  })

  it('other devices keep their sessions, both when re-login succeeds and when it fails', async () => {
    const { tab: phone, email } = await t.register()
    const laptop = t.newTab()
    await t.login(laptop, email)
    const phoneOld = phone.sessionId as string
    const laptopId = laptop.sessionId as string

    await t.denyRedis('del')
    try {
      await phone.fetchCsrf()
      assert.equal((await phone.req('POST', '/api/auth/login', { body: { email, password: PASSWORD }, context: null })).statusCode, 503)
    } finally {
      await t.allowRedis('del')
    }
    assert.equal(await isValid(laptopId), true)
    assert.equal(await isValid(phoneOld), true)

    assert.equal((await t.login(phone, email)).statusCode, 200)
    assert.equal(await isValid(phoneOld), false, "the phone's previous session was replaced")
    assert.equal(await isValid(laptopId), true, "the laptop's session survived")
  })

  it('logout failure: 503, cookie not cleared, no false success; works again afterwards', async () => {
    const { tab } = await t.register()
    const id = tab.sessionId as string

    await t.denyRedis('del')
    let response
    try {
      response = await tab.req('POST', '/api/auth/logout')
    } finally {
      await t.allowRedis('del')
    }

    assert.equal(response.statusCode, 503)
    assert.equal(response.json().success, false)
    assert.ok(!tab.setCookies(response).some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)), 'the cookie was not cleared')
    assert.equal(tab.sessionId, id)
    assert.equal(await isValid(id), true, 'honest answer: the session is still alive on the server')

    assert.equal((await tab.req('POST', '/api/auth/logout')).statusCode, 200)
    assert.equal(await isValid(id), false)
  })

  it('a replacement leaves exactly one new session key for the browser (old one removed atomically)', async () => {
    const { tab, email } = await t.register()
    const old = tab.sessionId as string
    const before = await t.sessionKeyCount()

    await t.login(tab, email)

    assert.equal(await t.sessionKeyCount(), before)
    assert.equal(await t.raw.exists(sessionKey(old)), 0)
    assert.equal(await t.raw.exists(sessionKey(tab.sessionId as string)), 1)
  })
})

describe('F-4: session context precondition (server side)', { skip }, () => {
  it('login/register/me expose a derived context id that is not the session id nor its hash', async () => {
    const { tab } = await t.register()
    const me = (await tab.req('GET', '/api/auth/me', { context: null })).json().data

    assert.equal(me.contextId, tab.contextId)
    assert.ok(me.contextId && me.contextId !== tab.sessionId)
    assert.ok(!String(me.contextId).includes(tab.sessionId as string))
    assert.notEqual(me.contextId, createHash('sha256').update(tab.sessionId as string).digest('base64url'))
    assert.notEqual(me.contextId, createHash('sha256').update(tab.sessionId as string).digest('hex'))
  })

  it('accepts the matching context; the header stays optional for other clients', async () => {
    const { tab } = await t.register()

    assert.equal((await tab.req('GET', '/api/endpoints')).statusCode, 200)
    assert.equal((await tab.req('GET', '/api/endpoints', { context: null })).statusCode, 200)
    assert.equal((await tab.req('POST', '/api/endpoints', { body: endpointPayload() })).statusCode, 201)
  })

  it('rejects malformed, foreign and cookie-less contexts with 409 before any handler runs', async () => {
    const { tab } = await t.register()
    const other = await t.register()
    const before = await t.prisma.endpoint.count()

    for (const context of ['garbage', 'A'.repeat(43), other.tab.contextId as string]) {
      assert.equal((await tab.req('GET', '/api/endpoints', { context })).statusCode, 409, context)
      assert.equal((await tab.req('POST', '/api/endpoints', { body: endpointPayload(), context })).statusCode, 409, context)
    }

    const anonymous = t.newTab()
    await anonymous.fetchCsrf()
    assert.equal((await anonymous.req('GET', '/api/endpoints', { context: tab.contextId })).statusCode, 409, 'claims a session but has no cookie')
    assert.equal(await t.prisma.endpoint.count(), before, 'no handler ran')
  })

  it('tab 2 (still on account A) cannot act as account B after tab 1 switched accounts, even with a fresh CSRF token (retry scenario)', async () => {
    const a = await t.register()
    const b = await t.register()
    const tab1 = a.tab
    const tab2 = tab1.sibling() // mesma sessão do navegador, ainda "acreditando" ser A

    await tab1.req('POST', '/api/auth/logout')
    await t.login(tab1, b.email)

    const countBefore = await t.prisma.endpoint.count({ where: { userId: b.userId } })

    // Primeira tentativa: o contexto antigo já é recusado (409), antes mesmo do CSRF.
    assert.equal((await tab2.req('POST', '/api/endpoints', { body: endpointPayload('from-tab2') })).statusCode, 409)

    // O que o retry de CSRF faria: renovar o token sob a sessão atual (B) e repetir com o contexto ORIGINAL (A).
    await tab2.fetchCsrf()
    const retried = await tab2.req('POST', '/api/endpoints', { body: endpointPayload('from-tab2') })
    assert.equal(retried.statusCode, 409)
    assert.equal(await t.prisma.endpoint.count({ where: { userId: b.userId } }), countBefore, 'nothing was created under B')

    // Leituras também são recusadas, em vez de mostrar dados de B numa tela de A.
    assert.equal((await tab2.req('GET', '/api/endpoints')).statusCode, 409)

    // Depois de revalidar (/me) a aba 2 passa a ser B de verdade.
    const me = (await tab2.req('GET', '/api/auth/me', { context: null })).json().data
    tab2.contextId = me.contextId
    await tab2.fetchCsrf()
    assert.equal(me.user.id, b.userId)
    assert.equal((await tab2.req('GET', '/api/endpoints')).statusCode, 200)
  })

  it('logout in one tab: the other tab is told (409) instead of being treated as signed in', async () => {
    const { tab } = await t.register()
    const tab2 = tab.sibling()

    await tab.req('POST', '/api/auth/logout')

    assert.equal((await tab2.req('GET', '/api/endpoints')).statusCode, 409)
    assert.equal((await tab2.req('POST', '/api/auth/logout')).statusCode, 409, 'a stale tab cannot log out a different session')
  })

  it('a session that expires keeps the same context but is refused with 401', async () => {
    const { tab } = await t.register()
    await t.raw.expire(sessionKey(tab.sessionId as string), 1)
    await new Promise((resolve) => setTimeout(resolve, 1500))

    assert.equal((await tab.req('GET', '/api/endpoints')).statusCode, 401)
  })

  it('CORS preflight allows the X-Auth-Context header only for listed origins', async () => {
    const ok = await t.app.inject({ method: 'OPTIONS', url: '/api/endpoints', headers: { origin: ORIGIN, 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-auth-context' } })
    assert.match(String(ok.headers['access-control-allow-headers']).toLowerCase(), /x-auth-context/)

    const denied = await t.app.inject({ method: 'OPTIONS', url: '/api/endpoints', headers: { origin: 'https://evil.example.com', 'access-control-request-method': 'GET', 'access-control-request-headers': 'x-auth-context' } })
    assert.equal(denied.headers['access-control-allow-origin'], undefined)
  })
})
