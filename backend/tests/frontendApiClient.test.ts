/**
 * Lógica do cliente de API do frontend (frontend/src/lib/api.ts) executada em Node com fetch e
 * BroadcastChannel SIMULADOS. São testes de lógica, NÃO testes de navegador: o comportamento real
 * (cookies, SameSite, BroadcastChannel entre abas reais, visibilitychange) está no roteiro manual.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const api = require('../../frontend/src/lib/api.ts') as typeof import('../../frontend/src/lib/api')

const CSRF = 'Invalid or missing CSRF token'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const fail = (status: number, error: string) => json(status, { success: false, data: null, error })
const ok = (status = 200, data: unknown = {}) => json(status, { success: true, data, error: null })

type Call = { url: string; method: string; headers: Headers }
type Reply = Response | Error | ((call: Call) => Response | Promise<Response>)

class Bus {
  channels: FakeChannel[] = []
  messages: unknown[] = []
}
class FakeChannel {
  listeners: Array<(event: { data: unknown }) => void> = []
  constructor(private bus: Bus) {
    bus.channels.push(this)
  }
  postMessage(message: unknown) {
    this.bus.messages.push(JSON.parse(JSON.stringify(message)))
    for (const channel of this.bus.channels) {
      if (channel !== this) channel.listeners.forEach((listener) => listener({ data: JSON.parse(JSON.stringify(message)) }))
    }
  }
  addEventListener(_type: 'message', listener: (event: { data: unknown }) => void) {
    this.listeners.push(listener)
  }
}

const makeTab = (opts: { bus?: Bus | null; replies?: (call: Call) => Reply } = {}) => {
  const events: string[] = []
  const calls: Call[] = []
  let counter = 0
  const target = { dispatchEvent: (event: Event) => (events.push(event.type), true) }
  const state = { replies: opts.replies ?? ((): Reply => ok()), csrfFetches: 0 }

  const client = api.createApiClient({
    baseUrl: 'http://api.test',
    events: target,
    randomId: () => `tab-${++counter}-${Math.random()}`,
    removeLegacyToken: () => undefined,
    createChannel: () => (opts.bus ? new FakeChannel(opts.bus) : null),
    fetchImpl: async (url, init) => {
      const call: Call = { url, method: String(init?.method ?? 'GET'), headers: new Headers(init?.headers) }
      if (url.endsWith('/api/auth/csrf')) {
        state.csrfFetches++
        return ok(200, { csrfToken: `csrf-${state.csrfFetches}` })
      }
      calls.push(call)
      const reply = state.replies(call)
      const resolved = typeof reply === 'function' ? await reply(call) : reply
      if (resolved instanceof Error) throw resolved
      return resolved.clone()
    },
  })

  return { client, events, calls, state }
}

describe('retry: only a CSRF rejection, once, in the same identity', () => {
  it('retries a CSRF rejection once and succeeds, resending the ORIGINAL context', async () => {
    let n = 0
    const tab = makeTab({ replies: () => (++n === 1 ? fail(403, CSRF) : ok(201)) })
    tab.client.setContext('ctx-A')

    const response = await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })

    assert.equal(response.status, 201)
    assert.equal(tab.calls.length, 2)
    assert.deepEqual(tab.calls.map((call) => call.headers.get('x-auth-context')), ['ctx-A', 'ctx-A'])
    assert.equal(tab.state.csrfFetches, 2, 'the token is refreshed before the retry')
  })

  it('never retries generic 403, 401, 500, 503 or network failures', async () => {
    const cases: Array<[string, Reply]> = [
      ['generic 403', fail(403, 'Forbidden')],
      ['403 other text', fail(403, 'nope')],
      ['401', fail(401, 'Unauthorized')],
      ['500', fail(500, 'Internal Server Error')],
      ['503', fail(503, 'Service unavailable')],
      ['network', new TypeError('Failed to fetch')],
    ]

    for (const [name, reply] of cases) {
      const tab = makeTab({ replies: () => reply })
      tab.client.setContext('ctx-A')
      await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }).catch(() => undefined)
      assert.equal(tab.calls.length, 1, name)
    }
  })

  it('allows at most one extra attempt', async () => {
    const tab = makeTab({ replies: () => fail(403, CSRF) })
    tab.client.setContext('ctx-A')

    const response = await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })

    assert.equal(response.status, 403)
    assert.equal(tab.calls.length, 2)
  })

  it('does not retry safe methods, and a retry that returns 500 is not retried again', async () => {
    const get = makeTab({ replies: () => fail(403, CSRF) })
    await get.client.apiFetch('/api/endpoints')
    assert.equal(get.calls.length, 1)

    let n = 0
    const post = makeTab({ replies: () => (++n === 1 ? fail(403, CSRF) : fail(500, 'x')) })
    assert.equal((await post.client.apiFetch('/api/endpoints', { method: 'DELETE' })).status, 500)
    assert.equal(post.calls.length, 2)
  })

  it('cancels the retry when the identity changed while the first attempt was in flight', async () => {
    const tab = makeTab({
      replies: () => {
        // a conta muda (login/logout nesta aba ou aviso de outra) enquanto a resposta 403/CSRF volta
        tab.client.markAuthChanged('ctx-B', { broadcast: false })
        return fail(403, CSRF)
      },
    })
    tab.client.setContext('ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)
    assert.equal(tab.calls.length, 1, 'no second attempt under the new identity')
  })

  it('cancels the retry when only the context changed (no epoch bump)', async () => {
    const tab = makeTab({
      replies: () => {
        tab.client.setContext('ctx-B')
        return fail(403, CSRF)
      },
    })
    tab.client.setContext('ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)
    assert.equal(tab.calls.length, 1)
  })
})

describe('context header and stale responses', () => {
  it('sends X-Auth-Context on authenticated calls (and logout), never on login/register/me/csrf', async () => {
    const tab = makeTab()
    tab.client.setContext('ctx-A')

    for (const path of ['/api/endpoints', '/api/auth/logout']) await tab.client.apiFetch(path, { method: path.endsWith('logout') ? 'POST' : 'GET' })
    for (const path of ['/api/auth/login', '/api/auth/register']) await tab.client.apiFetch(path, { method: 'POST', body: '{}' })
    await tab.client.apiFetch('/api/auth/me')

    const sent = tab.calls.map((call) => [new URL(call.url).pathname, call.headers.get('x-auth-context')])
    assert.deepEqual(sent, [['/api/endpoints', 'ctx-A'], ['/api/auth/logout', 'ctx-A'], ['/api/auth/login', null], ['/api/auth/register', null], ['/api/auth/me', null]])
  })

  it('discards a response that arrives after the session changed during the request', async () => {
    const tab = makeTab({
      replies: () => {
        tab.client.markAuthChanged(null, { broadcast: false })
        return ok(200, [{ id: 'private-data-of-A' }])
      },
    })
    tab.client.setContext('ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints'), api.StaleSessionError)
  })

  it('treats a 409 context rejection as "nothing was executed": no retry, conflict + resync events', async () => {
    const tab = makeTab({ replies: () => fail(409, 'Session context changed') })
    tab.client.setContext('ctx-old')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)

    assert.equal(tab.calls.length, 1)
    assert.ok(tab.events.includes(api.sessionConflictEvent))
    assert.ok(tab.events.includes(api.authResyncEvent))
  })

  it('announces an expired session once and does not loop', async () => {
    const tab = makeTab({ replies: () => fail(401, 'Unauthorized') })
    tab.client.setContext('ctx-A')

    await tab.client.apiFetch('/api/endpoints')
    await tab.client.apiFetch('/api/endpoints')

    assert.equal(tab.events.filter((event) => event === api.sessionExpiredEvent).length, 1)
    assert.equal(tab.client.getContextId(), null)
  })

  it('a signed-out tab (no context) does not announce expiry on 401', async () => {
    const tab = makeTab({ replies: () => fail(401, 'Unauthorized') })
    await tab.client.apiFetch('/api/endpoints')
    assert.equal(tab.events.includes(api.sessionExpiredEvent), false)
  })
})

describe('cross-tab synchronisation (simulated BroadcastChannel)', () => {
  it('login/logout in tab 1 invalidates tab 2: epoch, CSRF token, UI events, in-flight responses', async () => {
    const bus = new Bus()
    const tab1 = makeTab({ bus })
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    let hold = false
    const tab2 = makeTab({ bus, replies: () => (hold ? async () => (await gate, ok(200, [{ id: 'old-account-data' }])) : ok()) })
    tab2.client.setContext('ctx-A')

    // tab 2 tem token CSRF em cache e uma leitura em voo
    await tab2.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })
    hold = true
    const csrfFetchesBefore = tab2.state.csrfFetches
    const epochBefore = tab2.client.getSessionEpoch()
    const inFlight = tab2.client.apiFetch('/api/endpoints')

    tab1.client.markAuthChanged('ctx-B') // tab 1 faz login como B
    release()

    await assert.rejects(inFlight, api.StaleSessionError)
    assert.equal(tab2.client.getSessionEpoch(), epochBefore + 1)
    assert.ok(tab2.events.includes(api.authChangedEvent), 'private data is cleared immediately')
    assert.ok(tab2.events.includes(api.authResyncEvent), 'tab 2 is asked to revalidate /me')
    assert.equal(tab2.client.getContextId(), 'ctx-A', 'keeps the old context so the server keeps refusing it (409) until revalidated')

    // o token em cache foi invalidado: a próxima mutação busca outro
    hold = false
    await tab2.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })
    assert.equal(tab2.state.csrfFetches, csrfFetchesBefore + 1)
  })

  it('does not ping-pong: a remote change is never re-broadcast', async () => {
    const bus = new Bus()
    const tab1 = makeTab({ bus })
    makeTab({ bus })
    makeTab({ bus })

    tab1.client.markAuthChanged(null)

    assert.equal(bus.messages.length, 1)
  })

  it('does not rebroadcast local revalidation changes either (broadcast: false)', () => {
    const bus = new Bus()
    const tab1 = makeTab({ bus })
    makeTab({ bus })

    tab1.client.markAuthChanged('ctx-C', { broadcast: false })

    assert.equal(bus.messages.length, 0)
  })

  it('the channel message carries no cookies, session ids, context ids, tokens, passwords or data', () => {
    const bus = new Bus()
    const tab1 = makeTab({ bus })
    makeTab({ bus })
    tab1.client.setContext('ctx-SECRET-LOOKING')

    tab1.client.markAuthChanged('ctx-NEW-SECRET')

    assert.deepEqual(Object.keys(bus.messages[0] as object).sort(), ['sender', 'type', 'version'])
    assert.doesNotMatch(JSON.stringify(bus.messages), /ctx-|csrf|cookie|session|password|token/i)
  })

  it('ignores malformed or foreign messages', () => {
    const bus = new Bus()
    const tab2 = makeTab({ bus })
    makeTab({ bus })
    const before = tab2.client.getSessionEpoch()

    for (const data of [null, 'x', 42, {}, { type: 'other', version: 1, sender: 'a' }, { type: 'monitorae:auth-changed', version: 2, sender: 'a' }, { type: 'monitorae:auth-changed', version: 1 }]) {
      bus.channels[0].listeners.forEach((listener) => listener({ data }))
    }

    assert.equal(tab2.client.getSessionEpoch(), before)
  })

  it('still works, safely, without BroadcastChannel', async () => {
    const tab = makeTab({ bus: null })
    tab.client.setContext('ctx-A')

    assert.doesNotThrow(() => tab.client.markAuthChanged('ctx-B'))
    assert.equal(tab.client.getContextId(), 'ctx-B')
    assert.equal((await tab.client.apiFetch('/api/endpoints')).status, 200)
  })
})
