/**
 * Prompt 01B.9 (SKY-02) — respostas PASSIVAS nunca emitem Set-Cookie de sessão. O navegador aplica o Set-Cookie de
 * qualquer resposta que chegue, mesmo atrasada; só login/registro (criam) e logout (explícito) mexem no cookie.
 * Aplicação Fastify real + Postgres e Redis descartáveis (inject, sem navegador).
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { dockerAvailable } from './helpers/testInfra'
import { SESSION_COOKIE, startTestApp, TestApp } from './helpers/integrationApp'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
let t: TestApp

const sessionSetCookies = (response: { headers: Record<string, unknown> }) =>
  ([response.headers['set-cookie'] ?? []].flat() as string[]).filter((c) => c.startsWith(`${SESSION_COOKIE}=`))

before(async () => {
  if (skip) return
  t = await startTestApp()
})
after(async () => {
  await t?.teardown()
})

describe('static: only login, register and logout may write the session cookie', () => {
  it('setSessionCookie/clearSessionCookie are used only by routes/auth.ts (never by middleware or other routes)', () => {
    const root = path.resolve(__dirname, '..', 'src')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name)
        statSync(full).isDirectory() ? walk(full) : files.push(full)
      }
    }
    walk(root)

    const users = files
      .filter((f) => !f.endsWith(path.join('lib', 'sessionCookie.ts')))
      .filter((f) => /\b(setSessionCookie|clearSessionCookie)\b|setCookie\(|clearCookie\(/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(root, f).replace(/\\/g, '/'))

    assert.deepEqual(users, ['routes/auth.ts'])
  })
})

describe('passive responses never touch the session cookie', { skip }, () => {
  it('401 for a revoked/expired session (private route and /me): no Set-Cookie at all', async () => {
    const { tab } = await t.register()
    const revoked = tab.sessionId as string
    await t.raw.flushdb() // sessão expirada/revogada no Redis; o cookie continua no navegador

    for (const url of ['/api/auth/me', '/api/endpoints']) {
      const response = await tab.req('GET', url)
      assert.equal(response.statusCode, 401, url)
      assert.deepEqual(sessionSetCookies(response), [], `${url} must not emit a session Set-Cookie`)
    }
    assert.equal(tab.sessionId, revoked, 'the stale cookie stays in the browser jar until it expires or is replaced')
  })

  it('401 because the user no longer exists: session revoked in Redis, no Set-Cookie', async () => {
    const { tab, userId } = await t.register()
    await t.prisma.user.delete({ where: { id: userId } })

    const response = await tab.req('GET', '/api/auth/me')

    assert.equal(response.statusCode, 401)
    assert.deepEqual(sessionSetCookies(response), [])
    assert.equal((await tab.req('GET', '/api/auth/me')).statusCode, 401, 'the session is revoked (still 401)')
  })

  it('401 without cookie, with a malformed cookie and failed login: no session Set-Cookie', async () => {
    const anonymous = t.newTab()
    assert.deepEqual(sessionSetCookies(await anonymous.req('GET', '/api/auth/me')), [])

    const malformed = t.newTab()
    malformed.jar.set(SESSION_COOKIE, 'not-a-session')
    assert.deepEqual(sessionSetCookies(await malformed.req('GET', '/api/auth/me')), [])

    await anonymous.fetchCsrf()
    const bad = await anonymous.req('POST', '/api/auth/login', { body: { email: 'nobody@example.test', password: 'x'.repeat(12) }, context: null })
    assert.equal(bad.statusCode, 401)
    assert.deepEqual(sessionSetCookies(bad), [])
  })

  it('an old 401 landing after a new login cannot remove the new cookie (the 401 carries no cookie header)', async () => {
    const { tab, email } = await t.register()
    const stale = tab.sibling()
    const oldCookie = tab.sessionId as string
    await t.raw.flushdb()

    const oldResponse = await stale.req('GET', '/api/endpoints') // 401 produzido com o cookie antigo
    await t.login(tab, email) // login novo
    const newCookie = tab.sessionId as string
    // "entrega" tardia da resposta antiga: o jar do navegador só muda por Set-Cookie
    for (const cookie of oldResponse.cookies) tab.jar.set(cookie.name, cookie.value)

    assert.equal(oldResponse.statusCode, 401)
    assert.notEqual(newCookie, oldCookie)
    assert.equal(tab.sessionId, newCookie)
    assert.equal((await tab.req('GET', '/api/auth/me')).statusCode, 200)
  })
})

describe('explicit transitions still manage the cookie', { skip }, () => {
  it('logout revokes the session in Redis and clears the cookie', async () => {
    const { tab } = await t.register()
    const response = await tab.req('POST', '/api/auth/logout')

    assert.equal(response.statusCode, 200)
    assert.equal(sessionSetCookies(response).length, 1)
    assert.match(sessionSetCookies(response)[0], /Max-Age=0|Expires=Thu, 01 Jan 1970/i)
    assert.equal(tab.sessionId, undefined)
  })

  it('login with a stale (revoked/expired) cookie succeeds and replaces it', async () => {
    const { tab, email } = await t.register()
    const stale = tab.sessionId as string
    await t.raw.flushdb()

    const response = await t.login(tab, email)

    assert.equal(response.statusCode, 200)
    assert.equal(sessionSetCookies(response).length, 1)
    assert.notEqual(tab.sessionId, stale)
    assert.equal((await tab.req('GET', '/api/auth/me')).statusCode, 200)
  })
})
