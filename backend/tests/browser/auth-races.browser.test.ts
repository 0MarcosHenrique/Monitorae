/**
 * Prompt 01B.9 — corridas de autenticação em NAVEGADOR REAL (Chromium/Edge via playwright-core, headless).
 *
 * O que roda de verdade: o navegador (jar de cookies, SameSite, Set-Cookie de respostas atrasadas, BroadcastChannel e
 * navigator.locks entre abas), o cliente REAL do frontend (frontend/src/lib/api.ts, transpilado sem alterações) e o
 * backend real (buildApp) sobre Postgres e Redis DESCARTÁVEIS. Um proxy HTTP de loopback retém requisições ou respostas
 * para produzir ordens de chegada que a rede real produz.
 * O que NÃO roda: o app Next.js nem o componente React AuthPanel — o harness chama as mesmas funções do cliente
 * (runAuthTransition + apiFetch + markAuthChanged) na mesma sequência que o AuthPanel. Não é cobertura completa do app.
 *
 * As asserções leem o cookie EFETIVAMENTE guardado pelo navegador (context.cookies) e a identidade devolvida por
 * GET /me, e comparam com o Redis; não confiam só no estado do JavaScript. Nenhum valor de cookie é impresso.
 * Pula sozinho sem Docker ou sem navegador (defina MONITORAE_BROWSER com o caminho do executável, se preciso).
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { after, before, describe, it } from 'node:test'
import Redis from 'ioredis'
import ts from 'typescript'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { dockerAvailable, startTestInfra, TestInfra } from '../helpers/testInfra'

const BROWSER_CANDIDATES = [
  process.env.MONITORAE_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter((p): p is string => Boolean(p))
const browserPath = BROWSER_CANDIDATES.find((p) => existsSync(p))
const skip = (!dockerAvailable() && 'Docker daemon not available') || (!browserPath && 'no Chromium-based browser found (set MONITORAE_BROWSER)') || false

/**
 * Portas: alocadas livres no `before` (nunca fixas), para que duas execuções da suíte ao mesmo tempo (ou um processo de
 * terceiros ocupando 3101/3102) não colidam. ORIGIN/API são conhecidos só depois disso.
 */
let PAGE_PORT = 0
let PROXY_PORT = 0
let ORIGIN = ''
let API = ''
const reservePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer()

    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo

      probe.close(() => resolve(port))
    })
  })
const PASSWORD = 'correct horse battery'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const sha = (value: string) => createHash('sha256').update(value).digest('hex')

/* eslint-disable @typescript-eslint/no-explicit-any */
type Hold = { mode: 'request' | 'response' | 'body'; match: (method: string, url: string) => boolean; gate: Promise<void>; captured: () => void }

const startProxy = async (backendPort: number) => {
  const holds: Hold[] = []
  const seen: string[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const method = req.method ?? 'GET'
      const url = req.url ?? '/'
      seen.push(`${method} ${url.split('?')[0]}`)
      const hold = holds.find((h) => h.match(method, url))
      if (hold) holds.splice(holds.indexOf(hold), 1) // uso único
      const forward = () => {
        const up = http.request({ host: '127.0.0.1', port: backendPort, method, path: url, headers: { ...req.headers, connection: 'close' } }, (upRes) => {
          const out: Buffer[] = []
          upRes.on('data', (c) => out.push(c))
          upRes.on('end', () => {
            const deliver = () => {
              res.writeHead(upRes.statusCode ?? 500, { ...upRes.headers, connection: 'close' })
              res.end(Buffer.concat(out))
            }
            hold?.captured() // a resposta chegou do backend (o servidor JÁ executou) e fica retida a partir daqui
            if (hold?.mode === 'body') {
              res.writeHead(upRes.statusCode ?? 500, { ...upRes.headers, connection: 'close' })
              res.flushHeaders()
              void hold.gate.then(() => res.end(Buffer.concat(out)))
            } else if (hold?.mode === 'response') void hold.gate.then(deliver)
            else deliver()
          })
        })
        up.on('error', () => res.destroy())
        up.end(body)
      }
      if (hold?.mode === 'request') {
        hold.captured()
        void hold.gate.then(forward)
      }
      else forward()
    })
  })
  await new Promise<void>((resolve) => server.listen(PROXY_PORT, '127.0.0.1', () => resolve()))

  return {
    /** Requisições recebidas pelo proxy (método + caminho), na ordem. */
    seen,
    /** Retém a próxima requisição (ou resposta) que casar; devolve a função que a libera. */
    hold: (mode: Hold['mode'], match: Hold['match']) => {
      let release!: () => void
      let captured!: () => void
      const heldPromise = new Promise<void>((resolve) => (captured = resolve))
      holds.push({ mode, match, gate: new Promise<void>((resolve) => (release = resolve)), captured })
      // `release()` libera; `release.captured` resolve quando a requisição/resposta retida chegou ao proxy (condição observável).
      return Object.assign(release, { captured: heldPromise })
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

// Cliente REAL do frontend, transpilado sem alteração para um script de navegador (api.ts não tem imports).
const buildClientBundle = () => {
  const source = readFileSync(path.resolve(__dirname, '..', '..', '..', 'frontend', 'src', 'lib', 'api.ts'), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } })

  return `var process={env:{NEXT_PUBLIC_BACKEND_URL:${JSON.stringify(API)}}};var module={exports:{}};var exports=module.exports;\n${outputText}\nwindow.MonitoraeApi=module.exports;`
}

let infra: TestInfra
let admin: Redis
let prisma: typeof import('../../src/lib/prisma').prisma
let app: Awaited<ReturnType<(typeof import('../../src/app'))['buildApp']>>
let proxy: Awaited<ReturnType<typeof startProxy>>
let pageServer: http.Server
let browser: any
let alice: { email: string; id: string }
let bob: { email: string; id: string }

before(async () => {
  if (skip) return
  PAGE_PORT = await reservePort()
  PROXY_PORT = await reservePort()
  ORIGIN = `http://localhost:${PAGE_PORT}`
  API = `http://localhost:${PROXY_PORT}`
  infra = await startTestInfra()
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: infra.databaseUrl,
    REDIS_URL: infra.redisUrl,
    AUTH_TOKEN_SECRET: infra.authSecret,
    AUTH_TOKEN_TTL_SECONDS: '3600',
    CORS_ORIGINS: ORIGIN,
  })
  prisma = (await import('../../src/lib/prisma')).prisma
  const { hashPassword } = await import('../../src/services/auth')
  app = await (await import('../../src/app')).buildApp({ logger: false })
  await app.listen({ port: 0, host: '127.0.0.1' })
  admin = new Redis({ host: '127.0.0.1', port: infra.redisPort, password: infra.redisPassword })
  proxy = await startProxy((app.server.address() as { port: number }).port)

  const bundle = buildClientBundle()
  pageServer = http.createServer((req, res) => {
    const isBundle = req.url === '/bundle.js'
    res.setHeader('content-type', isBundle ? 'text/javascript' : 'text/html')
    res.end(isBundle ? bundle : '<!doctype html><title>harness</title><script src="/bundle.js"></script>')
  })
  await new Promise<void>((resolve) => pageServer.listen(PAGE_PORT, '127.0.0.1', () => resolve()))

  const mkUser = async (name: string) => {
    const email = `${name}-${randomBytes(3).toString('hex')}@example.test`
    const user = await prisma.user.create({ data: { email, name, slug: `${name}-${randomBytes(4).toString('hex')}`, passwordHash: hashPassword(PASSWORD) } })
    return { email, id: user.id }
  }
  alice = await mkUser('alice')
  bob = await mkUser('bob')

  const { chromium } = await import('playwright-core')
  browser = await chromium.launch({ executablePath: browserPath, headless: true })
})

after(async () => {
  await browser?.close().catch(() => undefined)
  await proxy?.close()
  await new Promise<void>((resolve) => (pageServer ? pageServer.close(() => resolve()) : resolve()))
  await app?.close().catch(() => undefined)
  if (skip) return
  await (await import('../../src/workers/healthCheckQueue')).healthCheckQueue.close().catch(() => undefined)
  ;(await import('../../src/services/healthCheckRunner')).closeStatusPublisher()
  await prisma?.$disconnect().catch(() => undefined)
  admin?.disconnect()
  infra?.cleanup()
})

// ------------------------------------------------------------------ helpers
const cookieOf = async (ctx: any): Promise<string | null> => ((await ctx.cookies(API)).find((c: any) => c.name === 'monitorae_session')?.value as string | undefined) ?? null
const userOfCookie = async (ctx: any): Promise<'alice' | 'bob' | 'dead' | 'none'> => {
  const value = await cookieOf(ctx)
  if (!value) return 'none'
  const raw = await admin.get(`monitorae:session:${sha(value)}`)
  if (!raw) return 'dead'
  return JSON.parse(raw).userId === alice.id ? 'alice' : 'bob'
}
const liveSessionCount = async () => (await admin.keys('monitorae:session:*')).length

const newContext = async (opts: { withLocks: boolean }) => {
  await admin.flushdb()
  const ctx = await browser.newContext()
  // tsx/esbuild envolve funções nomeadas com __name(); as funções passadas a page.evaluate rodam no navegador, que não o tem.
  await ctx.addInitScript('window.__name = (f) => f')
  if (!opts.withLocks) {
    // Navegador "sem Web Locks": remove navigator.locks antes de qualquer script da página.
    await ctx.addInitScript(() => {
      Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true })
    })
  }
  return ctx
}

const openTab = async (ctx: any) => {
  const page = await ctx.newPage()
  await page.goto(`${ORIGIN}/`)
  await page.evaluate(() => {
    const w = window as any
    w.api = w.MonitoraeApi
    w.events = []
    for (const name of [w.api.sessionExpiredEvent, w.api.sessionConflictEvent, w.api.authResyncEvent, w.api.authChangedEvent]) {
      window.addEventListener(name, () => w.events.push(name))
    }
  })
  return page
}

/** Mesma sequência do AuthPanel: transição exclusiva (se houver Web Locks) com requisição + estado local dentro. */
const login = (page: any, email: string) =>
  page.evaluate(
    async ({ email, password }: any) => {
      const a = (window as any).api
      try {
        return await a.runAuthTransition(async (signal: AbortSignal) => {
          const response = await a.apiFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }), signal })
          const body = await response.json()
          if (response.ok) a.markAuthChanged(body.data.contextId, { user: body.data.user })
          return { status: response.status }
        })
      } catch (error: any) {
        return { err: error.name }
      }
    },
    { email, password: PASSWORD },
  )
const logout = (page: any) =>
  page.evaluate(async () => {
    const a = (window as any).api
    try {
      return await a.runAuthTransition(async (signal: AbortSignal) => {
        const response = await a.apiFetch('/api/auth/logout', { method: 'POST', signal })
        if (response.ok) a.markAuthChanged(null)
        return { status: response.status }
      })
    } catch (error: any) {
      return { err: error.name }
    }
  })
/** Inicia uma ação no fundo da página (a promessa fica em window[name]) para que possa ficar retida na rede. */
const startBackground = (page: any, name: string, expression: string) =>
  page.evaluate(({ name, expression }: any) => {
    const a = (window as any).api
    ;(window as any)[name] = new Function('a', 'password', `return (async()=>{ try { return await ${expression} } catch(e){ return {err:e.name} } })()`)(a, '')
  }, { name, expression })
const result = (page: any, name: string) => page.evaluate((name: string) => (window as any)[name], name)
const me = (page: any) =>
  page.evaluate(async (api: string) => {
    const response = await fetch(`${api}/api/auth/me`, { credentials: 'include' })
    const body = await response.json()
    return { status: response.status, user: (body.data?.user?.name as string | undefined) ?? null }
  }, API)
const privateCall = (page: any) =>
  page.evaluate(async () => {
    const a = (window as any).api
    try {
      const response = await a.apiFetch('/api/endpoints')
      return { status: response.status, expired: (window as any).events.includes(a.sessionExpiredEvent) }
    } catch (error: any) {
      return { err: error.name }
    }
  })
const loginBody = (email: string) => `a.runAuthTransition(async (signal)=>{ const r = await a.apiFetch('/api/auth/login',{method:'POST',body:JSON.stringify({email:'${email}',password:'${PASSWORD}'}),signal}); const b = await r.json(); if (r.ok) a.markAuthChanged(b.data.contextId,{user:b.data.user}); return {status:r.status} })`
const isLogin = (m: string, u: string) => m === 'POST' && u.startsWith('/api/auth/login')
const isLogout = (m: string, u: string) => m === 'POST' && u.startsWith('/api/auth/logout')

// ------------------------------------------------------------------ cenários
describe('real browser: auth races (real api.ts client, real backend, disposable Redis/Postgres)', { skip }, () => {
  it('OLD 401 arriving after a NEW login does not remove the new cookie (the server no longer clears the cookie on passive 401s)', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)
    await login(tab1, alice.email)
    assert.equal(await userOfCookie(ctx), 'alice')
    await tab2.evaluate(() => (window as any).api.ensureIdentity())

    await admin.flushdb() // a sessão antiga expira/é revogada: qualquer requisição antiga recebe 401
    const release = proxy.hold('request', (m, u) => m === 'GET' && u.startsWith('/api/endpoints'))
    await startBackground(tab1, 'old', `a.apiFetch('/api/endpoints').then(r=>({status:r.status}))`) // sai com o cookie ANTIGO e fica retida
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    assert.deepEqual(await login(tab2, bob.email), { status: 200 })
    assert.equal(await userOfCookie(ctx), 'bob')

    release()
    await result(tab1, 'old') // espera a resposta retida ser entregue (condição, não tempo fixo)

    assert.equal(await userOfCookie(ctx), 'bob', 'the late 401 must not touch the new cookie')
    assert.deepEqual(await me(tab2), { status: 200, user: 'bob' })
    assert.equal((await privateCall(tab2)).status, 200)
    assert.deepEqual(await result(tab1, 'old'), { err: 'StaleSessionError' }, 'the JS side still discards the old response')
    await ctx.close()
  })

  it('session expires during an in-flight request; the user logs in again while a late 401 is on its way: cookie stays the new session', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab = await openTab(ctx)
    await login(tab, alice.email)
    await admin.flushdb() // expiração durante a requisição
    const release = proxy.hold('response', (m, u) => m === 'GET' && u.startsWith('/api/auth/me'))
    await startBackground(tab, 'stale', `fetch('${API}/api/auth/me',{credentials:'include'}).then(r=>({status:r.status}))`)
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    assert.deepEqual(await login(tab, alice.email), { status: 200 })
    const fresh = await userOfCookie(ctx)
    assert.equal(fresh, 'alice')

    release()
    await sleep(400)

    assert.deepEqual(await result(tab, 'stale'), { status: 401 })
    assert.equal(await userOfCookie(ctx), 'alice', 'the late 401 did not clear the new cookie')
    assert.deepEqual(await me(tab), { status: 200, user: 'alice' })
    await ctx.close()
  })

  it('WITH Web Locks: logout response arriving late, login from another tab waits and ends with the login as the effective session', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)
    await login(tab1, alice.email)
    await tab2.evaluate(() => (window as any).api.ensureIdentity())

    const release = proxy.hold('response', isLogout)
    await startBackground(tab1, 'lo', `a.runAuthTransition(async (signal)=>{ const r = await a.apiFetch('/api/auth/logout',{method:'POST',signal}); if (r.ok) a.markAuthChanged(null); return {status:r.status} })`)
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    await startBackground(tab2, 'li', loginBody(bob.email))
    await sleep(400)
    assert.equal(await liveSessionCount(), 0, 'the login has not even been sent: it is waiting for the lock')

    release()
    await Promise.all([result(tab1, 'lo'), result(tab2, 'li')]) // `result` aguarda a promessa do fluxo: não depende de tempo fixo

    assert.deepEqual(await result(tab1, 'lo'), { status: 200 })
    assert.deepEqual(await result(tab2, 'li'), { status: 200 })
    assert.equal(await userOfCookie(ctx), 'bob')
    assert.deepEqual(await me(tab2), { status: 200, user: 'bob' })
    assert.equal(await liveSessionCount(), 1)
    assert.equal((await privateCall(tab2)).status, 200)
    await ctx.close()
  })

  it('WITHOUT Web Locks (navigator.locks absent): the late logout response still clears the newer cookie — a KNOWN LIMIT, not a guarantee', async () => {
    const ctx = await newContext({ withLocks: false })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)
    assert.equal(await tab1.evaluate(() => (window as any).api.hasCrossTabLock()), false)
    await login(tab1, alice.email)
    await tab2.evaluate(() => (window as any).api.ensureIdentity())

    const release = proxy.hold('response', isLogout)
    await startBackground(tab1, 'lo', `a.runAuthTransition(async (signal)=>{ const r = await a.apiFetch('/api/auth/logout',{method:'POST',signal}); if (r.ok) a.markAuthChanged(null); return {status:r.status} })`)
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    assert.deepEqual(await login(tab2, bob.email), { status: 200 })
    assert.equal(await userOfCookie(ctx), 'bob')

    release()
    await result(tab1, 'lo')

    // Sem exclusão entre abas nada impede o Set-Cookie atrasado do logout. O que se garante é segurança, não ordem:
    assert.equal(await userOfCookie(ctx), 'none', 'known limit: the explicit logout response, delivered late, clears the cookie')
    assert.deepEqual(await me(tab2), { status: 401, user: null }, 'the server never treats it as an authenticated request')
    assert.equal((await privateCall(tab2)).status, 401, 'tab 2 learns it is signed out (fail closed) instead of acting')
    await ctx.close()
  })

  it('WITH Web Locks: two logins whose responses would arrive out of order — the last processed login owns the cookie and the identity matches /me', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)

    const release = proxy.hold('response', isLogin)
    await startBackground(tab1, 'la', loginBody(alice.email))
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    await startBackground(tab2, 'lb', loginBody(bob.email))
    await sleep(300)
    assert.equal(await liveSessionCount(), 1, 'bob has not been sent yet: he waits for the lock')

    release()
    await Promise.all([result(tab1, 'la'), result(tab2, 'lb')])

    assert.deepEqual(await result(tab1, 'la'), { status: 200 })
    assert.deepEqual(await result(tab2, 'lb'), { status: 200 })
    assert.equal(await userOfCookie(ctx), 'bob')
    assert.deepEqual(await me(tab2), { status: 200, user: 'bob' })
    assert.equal(await liveSessionCount(), 1, 'bob replaced alice: no stray session')
    await ctx.close()
  })

  it('WITHOUT Web Locks: out-of-order login responses leave the OLDER session in the cookie; tab 2 (bob) cannot act under alice (fail closed)', async () => {
    const ctx = await newContext({ withLocks: false })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)

    const release = proxy.hold('response', isLogin)
    await startBackground(tab1, 'la', loginBody(alice.email))
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    assert.deepEqual(await login(tab2, bob.email), { status: 200 })
    assert.equal(await userOfCookie(ctx), 'bob')
    release()
    await result(tab1, 'la')

    assert.equal(await userOfCookie(ctx), 'alice', 'known limit: the late alice response won the cookie')
    assert.deepEqual(await me(tab2), { status: 200, user: 'alice' }, 'the effective identity is read from /me, not from tab 2 JS state')
    const before = await prisma.endpoint.count()
    const attempt = await tab2.evaluate(async () => {
      try {
        const r = await (window as any).api.apiFetch('/api/endpoints', { method: 'POST', body: JSON.stringify({ name: 'x', url: 'http://127.0.0.1:9/h', interval: 60 }) })
        return { status: r.status }
      } catch (error: any) {
        return { err: error.name }
      }
    })
    assert.notEqual((attempt as any).status, 201, 'the mutation never executes under the wrong identity')
    assert.equal(await prisma.endpoint.count(), before)
    await ctx.close()
  })

  it('identity switch between two tabs: tab 1 (alice) is marked stale and its mutation is cancelled; the cookie and /me say bob', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)
    await login(tab1, alice.email)
    await tab2.evaluate(() => (window as any).api.ensureIdentity())

    assert.deepEqual(await logout(tab1), { status: 200 })
    assert.deepEqual(await login(tab2, bob.email), { status: 200 })
    await sleep(300) // BroadcastChannel entre as abas reais

    assert.equal(await userOfCookie(ctx), 'bob')
    assert.deepEqual(await me(tab1), { status: 200, user: 'bob' })
    const before = await prisma.endpoint.count()
    const attempt = await tab1.evaluate(async () => {
      try {
        const r = await (window as any).api.apiFetch('/api/endpoints', { method: 'POST', body: JSON.stringify({ name: 'x', url: 'http://127.0.0.1:9/h', interval: 60 }) })
        return { status: r.status }
      } catch (error: any) {
        return { err: error.name }
      }
    })
    assert.deepEqual(attempt, { err: 'StaleSessionError' }, 'a mutation started under another identity is cancelled, not replayed')
    assert.equal(await prisma.endpoint.count(), before)
    await ctx.close()
  })
})

// ------------------------------------------------------------------ 01B.11: orçamento de tempo, abort e recuperação
/** Cliente REAL com orçamentos curtos (a página usa o mesmo código; só os tempos mudam) em window.short. */
const useShortClient = (page: any, budgets: { transition: number; revalidate: number; acquire: number; identity?: number }) =>
  page.evaluate((b: any) => {
    const w = window as any
    w.short = w.MonitoraeApi.createApiClient({
      baseUrl: b.api,
      fetchImpl: (input: string, init?: RequestInit) => fetch(input, init),
      events: window,
      createChannel: () => null,
      removeLegacyToken: () => undefined,
      randomId: () => Math.random().toString(36).slice(2),
      locks: navigator.locks,
      transitionTimeoutMs: b.transition,
      revalidateTimeoutMs: b.revalidate,
      lockAcquireTimeoutMs: b.acquire,
      identityTimeoutMs: b.identity ?? 8000,
    })
  }, { ...budgets, api: API })
const shortLoginBody = (email: string) => `a.__short.runAuthTransition(async (signal)=>{ const r = await a.__short.apiFetch('/api/auth/login',{method:'POST',body:JSON.stringify({email:'${email}',password:'${PASSWORD}'}),signal}); const b = await r.json(); if (r.ok) a.__short.markAuthChanged(b.data.contextId,{user:b.data.user}); return {status:r.status} })`
const startShort = (page: any, name: string, expression: string) =>
  page.evaluate(({ name, expression }: any) => {
    const a = { __short: (window as any).short }
    ;(window as any)[name + '_t0'] = Date.now()
    ;(window as any)[name] = new Function('a', `return (async()=>{ try { const v = await ${expression}; return { ...v, ms: Date.now() - window.${name}_t0 } } catch(e){ return {err:e.name, ms: Date.now() - window.${name}_t0} } })()`)(a)
  }, { name, expression })
const isCsrf = (m: string, u: string) => m === 'GET' && u.startsWith('/api/auth/csrf')
const isMe = (m: string, u: string) => m === 'GET' && u.startsWith('/api/auth/me')

describe('01B.11 real browser: time budget inside the lock, abort semantics and 409 recovery', { skip }, () => {
  it('a hung /csrf does not hold the lock: the transition aborts within its budget and another tab signs in', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)
    await useShortClient(tab1, { transition: 1200, revalidate: 800, acquire: 10_000 })
    await useShortClient(tab2, { transition: 1200, revalidate: 800, acquire: 10_000 })
    const release = proxy.hold('response', isCsrf)
    const loginsBefore = proxy.seen.filter((l) => l === 'POST /api/auth/login').length

    await startShort(tab1, 'a', shortLoginBody(alice.email))
    await release.captured // retida no proxy (condição observável, não tempo fixo)
    await startShort(tab2, 'b', shortLoginBody(bob.email))
    await sleep(3500)

    const a = await result(tab1, 'a')
    const b = await result(tab2, 'b')
    assert.equal(a.err, 'AbortError', 'tab 1 was cancelled by its own budget')
    assert.ok(a.ms < 3000, `tab 1 finished inside its budget (${a.ms} ms)`)
    assert.equal(b.status, 200, 'tab 2 got the lock after the timeout')
    assert.equal(await userOfCookie(ctx), 'bob')
    assert.deepEqual(await me(tab2), { status: 200, user: 'bob' })
    assert.equal(proxy.seen.filter((l) => l === 'POST /api/auth/login').length - loginsBefore, 1, 'tab 1 never sent its login (cancelled at the CSRF step)')
    release()
    await ctx.close()
  })

  it('a hung /me during the revalidation does not hold the lock beyond transition + revalidation budgets', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab1 = await openTab(ctx)
    const tab2 = await openTab(ctx)
    await useShortClient(tab1, { transition: 1000, revalidate: 700, acquire: 10_000 })
    await useShortClient(tab2, { transition: 1000, revalidate: 700, acquire: 10_000 })
    const releaseLogin = proxy.hold('response', isLogin)
    const releaseMe = proxy.hold('response', isMe)

    await startShort(tab1, 'a', shortLoginBody(alice.email))
    await sleep(200)
    await startShort(tab2, 'b', shortLoginBody(bob.email))
    await sleep(4500)

    const a = await result(tab1, 'a')
    const b = await result(tab2, 'b')
    assert.equal(a.err, 'AbortError')
    assert.ok(a.ms >= 1000 && a.ms < 2600, `lock held for transition + revalidation only (${a.ms} ms)`)
    assert.equal(b.status, 200)
    assert.equal(await userOfCookie(ctx), 'bob')
    assert.deepEqual(await me(tab2), { status: 200, user: 'bob' })
    releaseLogin()
    releaseMe()
    await sleep(300)
    assert.equal(await userOfCookie(ctx), 'bob', 'late responses of the aborted operations did not change the cookie')
    await ctx.close()
  })

  it('abort is not a server cancel: the aborted login still executed, nothing was resent, /me tells the truth, and the retry hits the 409 instead of being repeated', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab = await openTab(ctx)
    await login(tab, alice.email) // cookie anterior P
    await useShortClient(tab, { transition: 800, revalidate: 800, acquire: 5000 })
    const logins = () => proxy.seen.filter((l) => l === 'POST /api/auth/login').length
    const before = logins()
    const release = proxy.hold('response', isLogin)

    await startShort(tab, 'a', shortLoginBody(alice.email))
    await release.captured // retida no proxy (condição observável, não tempo fixo)

    assert.equal((await result(tab, 'a')).err, 'AbortError')
    assert.equal(logins() - before, 1, 'sent once, never repeated automatically')
    assert.equal(await liveSessionCount(), 1, 'the server executed the aborted login (P replaced by an unreachable session)')
    assert.equal(await userOfCookie(ctx), 'dead', 'the browser still holds the old, now invalid cookie')
    assert.deepEqual(await me(tab), { status: 401, user: null }, 'the identity is read from /me, never assumed')
    release()
    await sleep(300)
    assert.equal(await userOfCookie(ctx), 'dead', 'the aborted response never reaches the cookie jar')

    // O usuário tenta de novo com o cookie inválido: o controle de concorrência do Redis responde 409 (não é contornado).
    const retry = await login(tab, alice.email)
    assert.deepEqual(retry, { status: 409 })
    assert.equal(logins() - before, 2, 'exactly the user retry, nothing automatic')
    assert.equal(await userOfCookie(ctx), 'dead', 'no automatic logout or cookie clearing')
    await ctx.close()
  })

  it('network failure (connection reset) sends the login once and leaves identity to /me', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab = await openTab(ctx)
    await useShortClient(tab, { transition: 3000, revalidate: 1000, acquire: 5000 })
    const before = proxy.seen.filter((l) => l === 'POST /api/auth/login').length

    // Aponta o cliente para uma porta fechada: a requisição falha na rede (sem nenhum repeat).
    const outcome = await tab.evaluate(async () => {
      const a = (window as any).MonitoraeApi.createApiClient({
        baseUrl: 'http://localhost:1',
        fetchImpl: (input: string, init?: RequestInit) => fetch(input, init),
        events: window, createChannel: () => null, removeLegacyToken: () => undefined, randomId: () => 'x', locks: navigator.locks,
        transitionTimeoutMs: 3000, revalidateTimeoutMs: 800, lockAcquireTimeoutMs: 5000, identityTimeoutMs: 800,
      })
      try {
        await a.runAuthTransition((signal: AbortSignal) => a.apiFetch('/api/auth/login', { method: 'POST', body: '{}', signal }))
        return 'ok'
      } catch (error: any) {
        return error.name
      }
    })

    assert.equal(outcome, 'TypeError')
    assert.equal(proxy.seen.filter((l) => l === 'POST /api/auth/login').length, before, 'nothing reached the real backend and nothing was retried')
    // O lock foi liberado: uma transição normal funciona logo em seguida.
    assert.deepEqual(await login(tab, alice.email), { status: 200 })
    assert.equal(await userOfCookie(ctx), 'alice')
    await ctx.close()
  })

  it('headers delivered (cookie applied) but body held past the abort: the cookie is real, /me adopts it', async () => {
    const ctx = await newContext({ withLocks: true })
    const tab = await openTab(ctx)
    await useShortClient(tab, { transition: 800, revalidate: 1500, acquire: 5000 })
    const release = proxy.hold('body', isLogin)

    await startShort(tab, 'a', shortLoginBody(alice.email))
    await release.captured // retida no proxy (condição observável, não tempo fixo)

    assert.equal((await result(tab, 'a')).err, 'AbortError')
    assert.equal(await userOfCookie(ctx), 'alice', 'the Set-Cookie came with the headers, before the abort')
    assert.deepEqual(await me(tab), { status: 200, user: 'alice' })
    assert.equal(await tab.evaluate(() => (window as any).short.getIdentityState()), 'resolved')
    assert.notEqual(await tab.evaluate(() => (window as any).short.getContextId()), null, 'the client adopted the identity from /me')
    release()
    await ctx.close()
  })
})
