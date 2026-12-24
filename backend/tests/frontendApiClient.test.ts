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
  const meCalls: Call[] = []
  const state = {
    replies: opts.replies ?? ((): Reply => ok()),
    csrfFetches: 0,
    // Resposta de GET /api/auth/me (por padrão: conta A logada).
    me: (): Reply => ok(200, { user: { id: 'u-A', email: 'a@example.test' }, contextId: 'ctx-A' }),
  }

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
      if (url.endsWith('/api/auth/me')) {
        meCalls.push(call)
        const me = state.me()
        const meResolved = typeof me === 'function' ? await me(call) : me
        if (meResolved instanceof Error) throw meResolved
        return meResolved.clone()
      }
      calls.push(call)
      const reply = state.replies(call)
      const resolved = typeof reply === 'function' ? await reply(call) : reply
      if (resolved instanceof Error) throw resolved
      return resolved.clone()
    },
  })

  return { client, events, calls, meCalls, state }
}

// Aba já identificada (equivale a ter feito login ou resolvido /me): evita depender de /me nos testes de retry.
const signedIn = (tab: ReturnType<typeof makeTab>, contextId: string, id = 'u-A') => {
  tab.client.markAuthChanged(contextId, { broadcast: false, user: { id, email: `${id}@example.test` } })
  tab.events.length = 0
}


describe('retry: only a CSRF rejection, once, in the same identity', () => {
  it('retries a CSRF rejection once and succeeds, resending the ORIGINAL context', async () => {
    let n = 0
    const tab = makeTab({ replies: () => (++n === 1 ? fail(403, CSRF) : ok(201)) })
    signedIn(tab, 'ctx-A')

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
      signedIn(tab, 'ctx-A')
      await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }).catch(() => undefined)
      assert.equal(tab.calls.length, 1, name)
    }
  })

  it('allows at most one extra attempt', async () => {
    const tab = makeTab({ replies: () => fail(403, CSRF) })
    signedIn(tab, 'ctx-A')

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
    signedIn(tab, 'ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)
    assert.equal(tab.calls.length, 1, 'no second attempt under the new identity')
  })

  it('cancels the retry when a concurrent /me resolution moved this tab to another identity', async () => {
    const tab = makeTab({
      replies: () => async () => {
        tab.state.me = () => ok(200, { user: { id: 'u-B', email: 'b@example.test' }, contextId: 'ctx-B' })
        await tab.client.ensureIdentity({ force: true })
        return fail(403, CSRF)
      },
    })
    signedIn(tab, 'ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)
    assert.equal(tab.calls.length, 1, 'the retry never ran under ctx-B')
    assert.equal(tab.client.getContextId(), 'ctx-B')
  })
})

describe('context header and stale responses', () => {
  it('sends X-Auth-Context on authenticated calls (and logout), never on login/register/me/csrf', async () => {
    const tab = makeTab()
    signedIn(tab, 'ctx-A')

    for (const path of ['/api/endpoints', '/api/auth/logout']) await tab.client.apiFetch(path, { method: path.endsWith('logout') ? 'POST' : 'GET' })
    for (const path of ['/api/auth/login', '/api/auth/register']) await tab.client.apiFetch(path, { method: 'POST', body: '{}' })
    await tab.client.apiFetch('/api/auth/me')

    const sent = tab.calls.map((call) => [new URL(call.url).pathname, call.headers.get('x-auth-context')])
    assert.deepEqual(sent, [['/api/endpoints', 'ctx-A'], ['/api/auth/logout', 'ctx-A'], ['/api/auth/login', null], ['/api/auth/register', null]])
    assert.equal(tab.meCalls.length, 1)
    assert.equal(tab.meCalls[0].headers.get('x-auth-context'), null, '/me never carries the context: it is how the client discovers it')
  })

  it('discards a response that arrives after the session changed during the request', async () => {
    const tab = makeTab({
      replies: () => {
        tab.client.markAuthChanged(null, { broadcast: false })
        return ok(200, [{ id: 'private-data-of-A' }])
      },
    })
    signedIn(tab, 'ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints'), api.StaleSessionError)
  })

  it('treats a 409 context rejection as "nothing was executed": no retry, conflict + resync events', async () => {
    const tab = makeTab({ replies: () => fail(409, 'Session context changed') })
    signedIn(tab, 'ctx-old')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)

    assert.equal(tab.calls.length, 1)
    assert.ok(tab.events.includes(api.sessionConflictEvent))
    assert.ok(tab.events.includes(api.authResyncEvent))
  })

  it('treats a 428 (context required) like a refusal: nothing executed, no retry, identity marked stale, conflict + resync', async () => {
    const tab = makeTab({ replies: () => fail(428, 'Session context required') })
    signedIn(tab, 'ctx-A')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)

    assert.equal(tab.calls.length, 1)
    assert.equal(tab.client.getIdentityState(), 'stale')
    assert.ok(tab.events.includes(api.sessionConflictEvent))
    assert.ok(tab.events.includes(api.authResyncEvent))
  })

  it('announces an expired session once and does not loop; afterwards private calls fail locally (no network)', async () => {
    const tab = makeTab({ replies: () => fail(401, 'Unauthorized') })
    signedIn(tab, 'ctx-A')

    await tab.client.apiFetch('/api/endpoints')
    const second = await tab.client.apiFetch('/api/endpoints')

    assert.equal(tab.events.filter((event) => event === api.sessionExpiredEvent).length, 1)
    assert.equal(tab.client.getContextId(), null)
    assert.equal(second.status, 401)
    assert.equal(tab.calls.length, 1, 'the second call never reached the network')
  })

  it('a signed-out tab does not announce expiry: the 401 is produced locally', async () => {
    const tab = makeTab({ replies: () => fail(401, 'Unauthorized') })
    tab.state.me = () => fail(401, 'Unauthorized')
    const response = await tab.client.apiFetch('/api/endpoints')

    assert.equal(response.status, 401)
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
    signedIn(tab2, 'ctx-A')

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

    // a identidade ficou obsoleta: a próxima operação revalida /me; se a conta mudou, a mutação é CANCELADA (não enviada)
    assert.equal(tab2.client.getIdentityState(), 'stale')
    hold = false
    tab2.state.me = () => ok(200, { user: { id: 'u-B', email: 'b@example.test' }, contextId: 'ctx-B' })
    const callsBefore = tab2.calls.length
    await assert.rejects(tab2.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)
    assert.equal(tab2.calls.length, callsBefore, 'the mutation initiated under the old identity was not sent')
    assert.equal(tab2.client.getContextId(), 'ctx-B')

    // a ação seguinte (já sob B) usa o contexto novo e um token CSRF novo
    await tab2.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })
    assert.equal(tab2.calls.at(-1)?.headers.get('x-auth-context'), 'ctx-B')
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
    signedIn(tab, 'ctx-A')

    assert.doesNotThrow(() => tab.client.markAuthChanged('ctx-B', { user: { id: 'u-B' } }))
    assert.equal(tab.client.getContextId(), 'ctx-B')
    assert.equal((await tab.client.apiFetch('/api/endpoints')).status, 200)
  })
})

describe('identity initialisation (reload) — simulated client, not a browser', () => {
  const gated = () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    return { gate, release }
  }

  it('after a reload every private operation waits for ONE shared /me and then carries the resolved context', async () => {
    const { gate, release } = gated()
    const tab = makeTab()
    tab.state.me = () => async () => (await gate, ok(200, { user: { id: 'u-A', email: 'a@example.test' }, contextId: 'ctx-A' }))

    const dashboard = tab.client.apiFetch('/api/endpoints')
    const detail = tab.client.apiFetch('/api/endpoints/abc')
    const form = tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })
    await new Promise((resolve) => setTimeout(resolve, 20))

    assert.equal(tab.calls.length, 0, 'nothing private left before /me resolved')
    assert.equal(tab.state.csrfFetches, 0, 'not even a CSRF token was requested')
    assert.equal(tab.meCalls.length, 1, 'a single /me shared by every consumer')
    assert.equal(tab.client.getIdentityState(), 'unresolved')

    release()
    await Promise.all([dashboard, detail, form])

    assert.equal(tab.meCalls.length, 1)
    assert.equal(tab.calls.length, 3)
    assert.deepEqual(tab.calls.map((call) => call.headers.get('x-auth-context')), ['ctx-A', 'ctx-A', 'ctx-A'])
    assert.equal(tab.client.getIdentityState(), 'resolved')
    assert.equal(tab.events.includes(api.authChangedEvent), false, 'the initial resolution does not reload the screen')
  })

  it('a signed-out reload: private reads and mutations fail locally with 401 — no network, no CSRF token', async () => {
    const tab = makeTab()
    tab.state.me = () => fail(401, 'Unauthorized')

    const read = await tab.client.apiFetch('/api/endpoints')
    const write = await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })

    assert.deepEqual([read.status, write.status], [401, 401])
    assert.deepEqual(await write.json(), { success: false, data: null, error: 'Unauthorized' })
    assert.equal(tab.calls.length, 0)
    assert.equal(tab.state.csrfFetches, 0)
    assert.equal(tab.client.getContextId(), null)
  })

  it('never sends a mutation with a null context (after logout in this tab)', async () => {
    const tab = makeTab()
    signedIn(tab, 'ctx-A')
    tab.client.markAuthChanged(null, { broadcast: false })

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      assert.equal((await tab.client.apiFetch('/api/endpoints/x', { method, body: '{}' })).status, 401)
    }

    assert.equal(tab.calls.length, 0)
  })

  it('if /me is unavailable (503/network) nothing private is sent, and the next operation tries /me again', async () => {
    const tab = makeTab()
    tab.state.me = () => fail(503, 'Service unavailable')
    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }))
    assert.equal(tab.calls.length, 0)
    assert.equal(tab.client.getIdentityState(), 'unresolved')

    tab.state.me = () => new TypeError('Failed to fetch')
    await assert.rejects(tab.client.apiFetch('/api/endpoints'))
    assert.equal(tab.calls.length, 0)

    tab.state.me = () => ok(200, { user: { id: 'u-A', email: 'a@example.test' }, contextId: 'ctx-A' })
    assert.equal((await tab.client.apiFetch('/api/endpoints')).status, 200)
    assert.equal(tab.calls.length, 1)
  })

  it('a /me answered across an auth change is not trusted: the client asks again', async () => {
    const tab = makeTab()
    let n = 0
    tab.state.me = () => async () => {
      n++
      if (n === 1) {
        tab.client.markAuthChanged('ctx-X', { broadcast: false, user: { id: 'u-X', email: 'x@example.test' } }) // login aqui, durante a consulta
        return ok(200, { user: { id: 'u-OLD', email: 'old@example.test' }, contextId: 'ctx-OLD' })
      }
      return ok(200, { user: { id: 'u-X', email: 'x@example.test' }, contextId: 'ctx-X' })
    }

    const result = await tab.client.ensureIdentity()

    assert.equal(tab.meCalls.length, 2)
    assert.equal(result.contextId, 'ctx-X')
    assert.equal(tab.client.getContextId(), 'ctx-X')
  })
})

describe('stale identity after another tab changed the account — simulated client', () => {
  const staleTab = (meAfter: () => Reply) => {
    const bus = new Bus()
    const other = makeTab({ bus })
    const tab = makeTab({ bus })
    signedIn(tab, 'ctx-A')
    other.client.markAuthChanged('ctx-other') // aviso de outra aba: esta fica 'stale'
    tab.state.me = meAfter
    return tab
  }

  it('account switched: reads re-resolve and use the NEW context; a mutation initiated before is cancelled, not sent', async () => {
    const tab = staleTab(() => ok(200, { user: { id: 'u-B', email: 'b@example.test' }, contextId: 'ctx-B' }))
    assert.equal(tab.client.getIdentityState(), 'stale')

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'DELETE' }), api.StaleSessionError)
    assert.equal(tab.calls.length, 0)
    assert.ok(tab.events.includes(api.sessionConflictEvent))

    const read = await tab.client.apiFetch('/api/endpoints')
    assert.equal(read.status, 200)
    assert.equal(tab.calls[0].headers.get('x-auth-context'), 'ctx-B', 'never the old context')
  })

  it('other tab only touched the session of the SAME account: the pending mutation proceeds under the confirmed context', async () => {
    const tab = staleTab(() => ok(200, { user: { id: 'u-A', email: 'u-A@example.test' }, contextId: 'ctx-A' }))

    assert.equal((await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })).status, 200)
    assert.equal(tab.calls.length, 1)
    assert.equal(tab.calls[0].headers.get('x-auth-context'), 'ctx-A')
  })

  it('signed out in the other tab: the stale tab ends signed out and mutations fail locally', async () => {
    const tab = staleTab(() => fail(401, 'Unauthorized'))

    await assert.rejects(tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' }), api.StaleSessionError)
    assert.equal((await tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })).status, 401)
    assert.equal(tab.calls.length, 0)
    assert.equal(tab.client.getContextId(), null)
  })

  it('account switch DURING a mutation: the response is discarded and there is no automatic retry', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const tab = makeTab({ replies: () => async () => (await gate, ok(201, { id: 'created-under-A' })) })
    signedIn(tab, 'ctx-A')

    const pending = tab.client.apiFetch('/api/endpoints', { method: 'POST', body: '{}' })
    await new Promise((resolve) => setTimeout(resolve, 10))
    tab.client.markAuthChanged('ctx-B', { broadcast: false, user: { id: 'u-B', email: 'b@example.test' } })
    release()

    await assert.rejects(pending, api.StaleSessionError)
    assert.equal(tab.calls.length, 1, 'no automatic resend under the new account')
  })
})
