/**
 * Prompt 01B.9 — serialização das transições explícitas de autenticação (frontend/src/lib/api.ts) com um
 * Web Locks SIMULADO (fila exclusiva com suporte a AbortSignal, como navigator.locks) e fetch simulado.
 * São testes de lógica, NÃO de navegador: o comportamento real (Set-Cookie aplicado pelo Edge, navigator.locks
 * entre abas reais) é exercido pelo roteiro de navegador real (ver docs/manual-browser-validation.md).
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const api = require('../../frontend/src/lib/api.ts') as typeof import('../../frontend/src/lib/api')

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Gerenciador de locks exclusivo compartilhado pelas "abas" (mesma origem). */
class FakeLocks {
  private held = false
  private waiting: Array<() => void> = []

  request<T>(_name: string, options: { signal?: AbortSignal }, callback: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.held = true
        callback().then(resolve, reject).finally(() => {
          this.held = false
          this.waiting.shift()?.()
        })
      }

      if (!this.held) return run()

      const entry = () => {
        options.signal?.removeEventListener('abort', onAbort)
        run()
      }
      const onAbort = () => {
        this.waiting = this.waiting.filter((w) => w !== entry)
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }
      this.waiting.push(entry)
      options.signal?.addEventListener('abort', onAbort)
    })
  }
}

type Gate = { promise: Promise<void>; open: () => void }
const gate = (): Gate => {
  let open!: () => void
  const promise = new Promise<void>((resolve) => (open = resolve))
  return { promise, open }
}

/** "Servidor" de teste: registra a ordem real de chegada e permite reter a resposta. */
const makeTab = (opts: { locks?: FakeLocks | null; log: string[]; hold?: (label: string) => Gate | undefined; name: string; transitionTimeoutMs?: number; lockAcquireTimeoutMs?: number; me?: () => Response | Error }) => {
  const events: string[] = []
  const target = { dispatchEvent: (event: Event) => (events.push(event.type), true) }
  let counter = 0
  const client = api.createApiClient({
    baseUrl: 'http://api.test',
    events: target,
    randomId: () => `${opts.name}-${++counter}`,
    removeLegacyToken: () => undefined,
    createChannel: () => null,
    locks: opts.locks ?? null,
    transitionTimeoutMs: opts.transitionTimeoutMs,
    lockAcquireTimeoutMs: opts.lockAcquireTimeoutMs,
    fetchImpl: async (url, init) => {
      const path = url.replace('http://api.test', '')
      if (path === '/api/auth/csrf') return json(200, { success: true, data: { csrfToken: 'csrf' }, error: null })
      if (path === '/api/auth/me') {
        opts.log.push(`${opts.name}:me`)
        const me = opts.me?.() ?? json(401, { success: false, data: null, error: 'Unauthorized' })
        if (me instanceof Error) throw me
        return me
      }
      const label = `${opts.name}:${path.split('/').pop()}`
      opts.log.push(`${label}:start`)
      const held = opts.hold?.(label)
      const aborted = new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
      if (held) await Promise.race([held.promise, aborted])
      opts.log.push(`${label}:response`)
      return json(200, { success: true, data: { user: { id: opts.name, email: `${opts.name}@x.test` }, contextId: `ctx-${opts.name}` }, error: null })
    },
  })

  /** Equivalente ao AuthPanel: requisição + leitura + estado local DENTRO do lock. */
  const transition = (action: 'login' | 'logout') =>
    client.runAuthTransition(async (signal) => {
      const response = await client.apiFetch(`/api/auth/${action}`, { method: 'POST', body: '{}', signal })
      const body = (await response.json()) as { data: { contextId: string; user: unknown } }
      opts.log.push(`${opts.name}:${action}:applied`)
      client.markAuthChanged(action === 'login' ? body.data.contextId : null, { broadcast: false, user: body.data.user })
    })

  return { client, events, transition }
}

describe('auth transitions with Web Locks: whole request + local state update run exclusively across tabs', () => {
  it('logout started first, response late, login from another tab: the login only STARTS after the logout response was applied', async () => {
    const locks = new FakeLocks()
    const log: string[] = []
    const logoutGate = gate()
    const tab1 = makeTab({ name: 'tab1', locks, log, hold: (label) => (label === 'tab1:logout' ? logoutGate : undefined) })
    const tab2 = makeTab({ name: 'tab2', locks, log })

    const logout = tab1.transition('logout')
    await sleep(20)
    const login = tab2.transition('login')
    await sleep(50)
    assert.deepEqual(log, ['tab1:logout:start'], 'the login has not been sent while the logout is in flight')

    logoutGate.open()
    await Promise.all([logout, login])

    assert.deepEqual(log, ['tab1:logout:start', 'tab1:logout:response', 'tab1:logout:applied', 'tab2:login:start', 'tab2:login:response', 'tab2:login:applied'])
    assert.equal(tab2.client.getContextId(), 'ctx-tab2')
  })

  it('two logins from two tabs: responses are processed in start order (no out-of-order Set-Cookie)', async () => {
    const locks = new FakeLocks()
    const log: string[] = []
    const g = gate()
    const tab1 = makeTab({ name: 'tab1', locks, log, hold: (label) => (label === 'tab1:login' ? g : undefined) })
    const tab2 = makeTab({ name: 'tab2', locks, log })

    const first = tab1.transition('login')
    await sleep(10)
    const second = tab2.transition('login')
    await sleep(30)
    g.open()
    await Promise.all([first, second])

    assert.deepEqual(log.filter((l) => l.endsWith(':response')), ['tab1:login:response', 'tab2:login:response'])
    assert.deepEqual(log.filter((l) => l.endsWith(':start')), ['tab1:login:start', 'tab2:login:start'])
    assert.ok(log.indexOf('tab1:login:applied') < log.indexOf('tab2:login:start'))
  })

  it('a hung request is aborted at the transition timeout, the lock is released, identity is revalidated and the next transition runs', async () => {
    const locks = new FakeLocks()
    const log: string[] = []
    const never = gate()
    const tab1 = makeTab({ name: 'tab1', locks, log, transitionTimeoutMs: 80, hold: (label) => (label === 'tab1:login' ? never : undefined) })
    const tab2 = makeTab({ name: 'tab2', locks, log })

    const stuck = tab1.transition('login')
    stuck.catch(() => undefined)
    await sleep(10)
    const next = tab2.transition('login')

    await assert.rejects(stuck, (e: unknown) => (e as Error).name === 'AbortError')
    await next

    assert.ok(log.includes('tab1:me'), 'identity revalidated after the failed transition')
    assert.ok(tab1.events.includes('monitorae:auth-resync'), 'the account panel is asked to adopt what the browser has')
    assert.equal(tab2.client.getContextId(), 'ctx-tab2')
    assert.ok(log.indexOf('tab2:login:start') > log.indexOf('tab1:me') - 1)
  })

  it('waiting too long for another tab: AuthBusyError, nothing is sent', async () => {
    const locks = new FakeLocks()
    const log: string[] = []
    const never = gate()
    const tab1 = makeTab({ name: 'tab1', locks, log, transitionTimeoutMs: 5_000, hold: () => never })
    const tab2 = makeTab({ name: 'tab2', locks, log, lockAcquireTimeoutMs: 60 })

    const holder = tab1.transition('login')
    holder.catch(() => undefined)
    await sleep(10)

    await assert.rejects(tab2.transition('login'), (e: unknown) => api.isAuthBusyError(e))
    assert.deepEqual(log.filter((l) => l.startsWith('tab2')), [], 'tab2 sent nothing')

    never.open()
    await holder
  })

  it('a stale logout (context changed by another tab while it waited) is refused by the server contract, not retried under another identity', async () => {
    // Contrato do cliente: o logout carrega X-Auth-Context; um 409 vira StaleSessionError e NÃO é reenviado.
    const log: string[] = []
    let sent = 0
    const events: string[] = []
    const client = api.createApiClient({
      baseUrl: 'http://api.test',
      events: { dispatchEvent: (e: Event) => (events.push(e.type), true) },
      randomId: () => 'x',
      removeLegacyToken: () => undefined,
      createChannel: () => null,
      locks: new FakeLocks(),
      fetchImpl: async (url) => {
        if (url.endsWith('/csrf')) return json(200, { success: true, data: { csrfToken: 'c' }, error: null })
        if (url.endsWith('/api/auth/me')) return json(401, { success: false, data: null, error: 'Unauthorized' })
        sent++
        log.push(url)
        return json(409, { success: false, data: null, error: 'Session context changed' })
      },
    })
    client.markAuthChanged('ctx-old', { broadcast: false, user: { id: 'a' } })

    await assert.rejects(
      client.runAuthTransition((signal) => client.apiFetch('/api/auth/logout', { method: 'POST', signal })),
      (e: unknown) => api.isStaleSessionError(e),
    )
    assert.equal(sent, 1, 'no automatic repeat')
  })
})

describe('auth transitions WITHOUT Web Locks: honest limits', () => {
  it('reports no cross-tab guarantee and serialises only inside one tab', async () => {
    const log: string[] = []
    const g = gate()
    const tab1 = makeTab({ name: 'tab1', locks: null, log, hold: (label) => (label === 'tab1:login' ? g : undefined) })

    assert.equal(tab1.client.hasCrossTabLock(), false)

    const a = tab1.transition('login')
    const b = tab1.transition('logout')
    await sleep(30)
    assert.deepEqual(log, ['tab1:login:start'], 'same tab: the second transition waits for the first')
    g.open()
    await Promise.all([a, b])

    assert.deepEqual(log.filter((l) => l.endsWith(':start')), ['tab1:login:start', 'tab1:logout:start'])
  })

  it('two tabs without locks DO overlap (no ordering is claimed between tabs)', async () => {
    const log: string[] = []
    const g = gate()
    const tab1 = makeTab({ name: 'tab1', locks: null, log, hold: (label) => (label === 'tab1:logout' ? g : undefined) })
    const tab2 = makeTab({ name: 'tab2', locks: null, log })

    const logout = tab1.transition('logout')
    await sleep(10)
    await tab2.transition('login')
    g.open()
    await logout

    assert.ok(log.indexOf('tab2:login:response') < log.indexOf('tab1:logout:response'), 'the late logout response arrives after the login: nothing prevents it without locks')
  })

  it('a failed transition revalidates identity (/me) even without locks', async () => {
    const log: string[] = []
    const tab = makeTab({ name: 'tab1', locks: null, log, transitionTimeoutMs: 40, hold: () => gate() })

    await assert.rejects(tab.transition('login'))

    assert.ok(log.includes('tab1:me'))
  })
})
