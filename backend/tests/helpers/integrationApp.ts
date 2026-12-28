/**
 * Aplicação Fastify real (buildApp) sobre Postgres e Redis DESCARTÁVEIS, mais um cliente HTTP que simula
 * "abas" do navegador (jar de cookies compartilhável). Não é um navegador: SameSite/CORS reais ficam no roteiro manual.
 */
import type { FastifyInstance } from 'fastify'
import Redis from 'ioredis'
import { assertDisposableDatabase, assertDisposableRedis, assertNoEarlyClients } from './isolation'
import { startTestInfra, TestInfra } from './testInfra'

export const ORIGIN = 'http://localhost:3000'
export const SESSION_COOKIE = 'monitorae_session'
export const PASSWORD = 'correct horse battery'

export class Tab {
  csrf = ''
  contextId: string | null = null

  constructor(
    private app: FastifyInstance,
    public jar: Map<string, string> = new Map(),
  ) {}

  /** Outra aba do MESMO navegador: compartilha o jar de cookies, mas guarda token CSRF e contexto próprios. */
  sibling() {
    const tab = new Tab(this.app, this.jar)
    tab.csrf = this.csrf
    tab.contextId = this.contextId
    return tab
  }

  async req(method: string, url: string, opts: { body?: unknown; csrf?: string | null; context?: string | null; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { origin: ORIGIN, ...(opts.headers ?? {}) }
    const csrf = opts.csrf === undefined ? this.csrf : opts.csrf
    const context = opts.context === undefined ? this.contextId : opts.context

    if (this.jar.size) headers.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ')
    if (csrf) headers['x-csrf-token'] = csrf
    if (context) headers['x-auth-context'] = context

    const response = await this.app.inject({ method: method as 'GET', url, headers, payload: opts.body as object | undefined })

    for (const cookie of response.cookies) {
      if (cookie.value === '' || cookie.maxAge === 0) this.jar.delete(cookie.name)
      else this.jar.set(cookie.name, cookie.value)
    }

    return response
  }

  async fetchCsrf() {
    this.csrf = (await this.req('GET', '/api/auth/csrf', { csrf: null, context: null })).json().data.csrfToken
  }

  get sessionId() {
    return this.jar.get(SESSION_COOKIE)
  }

  setCookies(response: { headers: Record<string, unknown> }) {
    return [response.headers['set-cookie'] ?? []].flat() as string[]
  }
}

export const setSessionCookies = (response: { headers: Record<string, unknown> }) =>
  ([response.headers['set-cookie'] ?? []].flat() as string[]).filter((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`) && !/Max-Age=0/i.test(cookie))

export type TestApp = {
  infra: TestInfra
  app: FastifyInstance
  raw: Redis
  prisma: typeof import('../../src/lib/prisma').prisma
  newTab: () => Tab
  register: (tab?: Tab) => Promise<{ tab: Tab; email: string; userId: string }>
  login: (tab: Tab, email: string) => Promise<ReturnType<Tab['req']>>
  denyRedis: (...commands: string[]) => Promise<void>
  allowRedis: (...commands: string[]) => Promise<void>
  sessionKeyCount: () => Promise<number>
  teardown: () => Promise<void>
}

let counter = 0

export const startTestApp = async (): Promise<TestApp> => {
  assertNoEarlyClients() // antes de subir qualquer infraestrutura e de qualquer consulta

  const infra = await startTestInfra()

  assertDisposableDatabase(infra.databaseUrl)
  assertDisposableRedis(infra.redisUrl)

  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: infra.databaseUrl,
    REDIS_URL: infra.redisUrl,
    AUTH_TOKEN_SECRET: infra.authSecret,
    AUTH_TOKEN_TTL_SECONDS: '3600',
    CORS_ORIGINS: ORIGIN,
  })

  const raw = new Redis({ host: '127.0.0.1', port: infra.redisPort, password: infra.redisPassword })
  const prisma = (await import('../../src/lib/prisma')).prisma
  const app = await (await import('../../src/app')).buildApp({ logger: false })
  await app.ready()

  const newTab = () => new Tab(app)

  const register = async (existing?: Tab) => {
    const tab = existing ?? newTab()
    const email = `user${++counter}-${Date.now()}@example.test`

    await tab.fetchCsrf()
    const response = await tab.req('POST', '/api/auth/register', { body: { email, password: PASSWORD, name: 'Test User' } })

    if (response.statusCode !== 201) throw new Error(`register failed: ${response.statusCode}`)

    tab.contextId = response.json().data.contextId
    await tab.fetchCsrf()

    return { tab, email, userId: response.json().data.user.id as string }
  }

  const login = async (tab: Tab, email: string) => {
    await tab.fetchCsrf()
    const response = await tab.req('POST', '/api/auth/login', { body: { email, password: PASSWORD }, context: null })

    if (response.statusCode === 200) {
      tab.contextId = response.json().data.contextId
      await tab.fetchCsrf()
    }

    return response
  }

  // ACL do Redis descartável: recusa comandos específicos para simular falhas parciais (ex.: revogação).
  const denyRedis = async (...commands: string[]) => {
    await raw.call('ACL', 'SETUSER', 'default', ...commands.map((command) => `-${command}`))
  }
  const allowRedis = async (...commands: string[]) => {
    await raw.call('ACL', 'SETUSER', 'default', ...commands.map((command) => `+${command}`))
  }

  const teardown = async () => {
    await app.close().catch(() => undefined)
    await (await import('../../src/workers/healthCheckQueue')).healthCheckQueue.close().catch(() => undefined)
    ;(await import('../../src/services/healthCheckRunner')).closeStatusPublisher()
    await prisma.$disconnect().catch(() => undefined)
    raw.disconnect()
    infra.cleanup()
  }

  return { infra, app, raw, prisma, newTab, register, login, denyRedis, allowRedis, sessionKeyCount: async () => (await raw.keys('monitorae:session:*')).length, teardown }
}
