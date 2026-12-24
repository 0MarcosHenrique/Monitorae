/**
 * Integração REAL da substituição de sessão (Prompt 01B.5): o script Lua e o createSessionStore reais,
 * um cliente ioredis com as MESMAS opções do app e um Redis 7 DESCARTÁVEL (container próprio, porta aleatória).
 * Falhas parciais são provocadas por ACL real do Redis (usuário dedicado; o usuário default nunca é alterado)
 * e falhas de transporte por um proxy TCP de loopback. Nada aqui é mock de Redis.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import Redis from 'ioredis'
import {
  classifyReplacement,
  createSessionStore,
  hashSessionId,
  REPLACE_SESSION_SCRIPT,
  REPLACEMENT_GUARD_PREFIX,
  SESSION_KEY_PREFIX,
  SessionReplacementConflictError,
  SessionStoreUnavailableError,
  withSessionScripts,
} from '../src/services/session'
import { startTcpProxy, TcpProxy } from './helpers/tcpProxy'
import { dockerAvailable, startTestRedis, TestRedis } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const TTL = 3600
const USER = 'user-A'
const SESS_USER = 'sessuser'
const SESS_PASSWORD = 'sess-test-password'

let infra: TestRedis
let admin: Redis
const opened: Redis[] = []

before(async () => {
  if (skip) return
  infra = await startTestRedis()
  admin = new Redis({ host: '127.0.0.1', port: infra.port, password: infra.password })
  // Usuário dedicado às sessões: as negações de comando valem só para ele.
  await admin.call('ACL', 'SETUSER', SESS_USER, 'on', `>${SESS_PASSWORD}`, '~*', '&*', '+@all')
})

after(async () => {
  for (const client of opened) client.disconnect()
  admin?.disconnect()
  infra?.cleanup()
})

const waitReady = (client: Redis) =>
  new Promise<void>((resolve, reject) => {
    if (client.status === 'ready') return resolve()
    client.once('ready', () => resolve())
    client.once('end', () => reject(new Error('redis ended before ready')))
  })

type StoreOptions = { port?: number; autoResend?: boolean; commandTimeout?: number; script?: string; verifyDelaysMs?: number[]; warnings?: string[] }

// Mesmas opções do app (enableOfflineQueue:false, maxRetriesPerRequest:1, connectTimeout:2000) — só o timeout é ajustável.
const makeStore = async ({ port = infra.port, autoResend = true, commandTimeout = 2000, script, verifyDelaysMs, warnings }: StoreOptions = {}) => {
  const redis = new Redis({
    host: '127.0.0.1',
    port,
    username: SESS_USER,
    password: SESS_PASSWORD,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout,
    autoResendUnfulfilledCommands: autoResend,
  })
  redis.on('error', () => undefined)
  opened.push(redis)
  await waitReady(redis)

  const store = createSessionStore({
    redis: withSessionScripts(redis, script),
    ttlSeconds: TTL,
    verifyDelaysMs,
    onWarning: warnings ? (event) => warnings.push(event) : undefined,
  })

  return { redis, store }
}

const keyOf = (sessionId: string) => `${SESSION_KEY_PREFIX}${hashSessionId(sessionId)}`
const guardOf = (sessionId: string) => `${REPLACEMENT_GUARD_PREFIX}${hashSessionId(sessionId)}`
const sessionKeys = async () => (await admin.keys(`${SESSION_KEY_PREFIX}*`)).sort()
// Chaves com conteúdo utilizável (ignora a marca inerte de 1 ms deixada pelo último recurso da compensação).
const liveKeys = async () => {
  const live: string[] = []
  for (const key of await sessionKeys()) if ((await admin.type(key)) === 'string' && (await admin.get(key))) live.push(key)
  return live
}
const denyDefaultless = (...commands: string[]) => admin.call('ACL', 'SETUSER', SESS_USER, ...commands.map((c) => `-${c}`))
const allowAll = () => admin.call('ACL', 'SETUSER', SESS_USER, '+@all')
const reset = async () => {
  await allowAll()
  await admin.flushdb()
}

const isLive = async (store: ReturnType<typeof createSessionStore>, sessionId: string) => (await store.get(sessionId)) !== null

describe('session replacement (Lua) on a real Redis', { skip }, () => {
  it('success: creates the new session, removes the previous one, writes the guard and keeps the absolute TTL', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)
    const next = await store.replace(USER, previous.sessionId)

    assert.equal(await isLive(store, next.sessionId), true)
    assert.equal(await isLive(store, previous.sessionId), false)
    assert.equal(await admin.get(guardOf(previous.sessionId)), hashSessionId(next.sessionId))

    const ttl = await admin.ttl(keyOf(next.sessionId))
    assert.ok(ttl > TTL - 5 && ttl <= TTL, `session TTL is absolute (${ttl})`)
    const guardTtl = await admin.ttl(guardOf(previous.sessionId))
    assert.ok(guardTtl > 0 && guardTtl <= 120, `guard is short-lived (${guardTtl})`)
    assert.deepEqual(await liveKeys(), [keyOf(next.sessionId)])
  })

  it('stores only the hash of the id (the Redis dump cannot be used as a cookie)', async () => {
    await reset()
    const { store } = await makeStore()
    const next = await store.replace(USER, undefined)
    const dump = JSON.stringify({ keys: await admin.keys('*'), values: await Promise.all((await admin.keys('*')).map((k) => admin.get(k))) })

    assert.equal(dump.includes(next.sessionId), false)
  })

  it('without a usable previous cookie it just creates a session; with an absent (expired) one it still works once', async () => {
    await reset()
    const { store } = await makeStore()
    const a = await store.replace(USER, undefined)
    const b = await store.replace(USER, 'not-a-session-id')
    assert.equal(await isLive(store, a.sessionId) && (await isLive(store, b.sessionId)), true)

    const expired = (await store.create(USER)).sessionId
    await admin.del(keyOf(expired))
    const c = await store.replace(USER, expired)
    assert.equal(await isLive(store, c.sessionId), true)
    assert.equal(await admin.get(guardOf(expired)), hashSessionId(c.sessionId))

    // A MESMA sessão anterior (já substituída) não gera uma segunda sessão válida.
    await assert.rejects(() => store.replace(USER, expired), SessionReplacementConflictError)
  })

  it('other devices of the same user are never touched', async () => {
    await reset()
    const { store } = await makeStore()
    const phone = await store.create(USER)
    const laptop = await store.create(USER)
    const tablet = await store.create(USER)
    const next = await store.replace(USER, laptop.sessionId)

    assert.equal(await isLive(store, phone.sessionId), true)
    assert.equal(await isLive(store, tablet.sessionId), true)
    assert.equal(await isLive(store, laptop.sessionId), false)
    assert.equal(await isLive(store, next.sessionId), true)
    assert.equal((await liveKeys()).length, 3)
  })

  it('SET succeeds but DEL is refused: the script undoes the new key (UNLINK), the previous session is preserved, 503-class error', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)

    await denyDefaultless('del')
    try {
      await assert.rejects(
        () => store.replace(USER, previous.sessionId),
        (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'revoke_failed_compensated',
      )
    } finally {
      await allowAll()
    }

    assert.deepEqual(await liveKeys(), [keyOf(previous.sessionId)], 'only the previous session exists; no orphan')
    assert.equal(await admin.exists(guardOf(previous.sessionId)), 0, 'the guard of a failed attempt is removed')
    assert.equal(await isLive(store, previous.sessionId), true)

    // Depois que a recusa some, a mesma troca funciona (nada ficou preso).
    const next = await store.replace(USER, previous.sessionId)
    assert.equal(await isLive(store, next.sessionId), true)
  })

  it('SET succeeds but DEL and UNLINK are refused: falls back to an inert 1 ms mark; nothing usable is left and the previous is preserved', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)

    await denyDefaultless('del', 'unlink')
    try {
      await assert.rejects(
        () => store.replace(USER, previous.sessionId),
        (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'revoke_failed_compensated',
      )
    } finally {
      await allowAll()
    }

    assert.deepEqual(await liveKeys(), [keyOf(previous.sessionId)], 'the new key holds no usable value')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.deepEqual(await sessionKeys(), [keyOf(previous.sessionId)], 'the inert mark expired by itself')
    assert.equal(await isLive(store, previous.sessionId), true)
  })

  it('compensation failure is reported (not masked as success): an unreachable orphan may remain, the previous session is preserved', async () => {
    await reset()
    const warnings: string[] = []
    // Cópia do script SEM o último recurso (marca inerte de 1 ms): com DEL e UNLINK recusados, desfazer é impossível.
    const withoutFallback = REPLACE_SESSION_SCRIPT.replace("if failed(r) then r = redis.pcall('SET', key, '', 'PX', 1) end", '')
    assert.notEqual(withoutFallback, REPLACE_SESSION_SCRIPT, 'the fallback line was found and removed')
    const { store } = await makeStore({ script: withoutFallback, warnings })
    const previous = await store.create(USER)

    await denyDefaultless('del', 'unlink')
    try {
      await assert.rejects(
        () => store.replace(USER, previous.sessionId),
        (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'compensation_failed',
      )
    } finally {
      await allowAll()
    }

    assert.deepEqual(warnings, ['session_compensation_failed'], 'the operator is warned')
    assert.equal(await isLive(store, previous.sessionId), true, 'the previous session was never removed')
    const live = await liveKeys()
    assert.equal(live.length, 2, 'real limit: one orphan new key remains (nobody knows its id)')
    assert.ok(live.includes(keyOf(previous.sessionId)))
    const orphan = live.find((key) => key !== keyOf(previous.sessionId)) as string
    assert.ok((await admin.ttl(orphan)) > 0, 'the orphan still expires by TTL')
  })

  it('SET refused: nothing changes and the previous session is preserved', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)

    await denyDefaultless('set')
    try {
      await assert.rejects(
        () => store.replace(USER, previous.sessionId),
        (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'set_failed',
      )
    } finally {
      await allowAll()
    }

    assert.deepEqual(await sessionKeys(), [keyOf(previous.sessionId)])
    assert.equal(await isLive(store, previous.sessionId), true)
  })

  it('script not permitted at all (EVAL/EVALSHA refused): definitive rejection, nothing applied', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)

    await denyDefaultless('evalsha', 'eval')
    try {
      await assert.rejects(
        () => store.replace(USER, previous.sessionId),
        (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'rejected',
      )
    } finally {
      await allowAll()
    }

    assert.deepEqual(await sessionKeys(), [keyOf(previous.sessionId)])
  })

  it('a previous key of an unexpected type is never replaced', async () => {
    await reset()
    const { store } = await makeStore()
    const bogus = 'A'.repeat(43)
    await admin.sadd(keyOf(bogus), 'x')

    await assert.rejects(
      () => store.replace(USER, bogus),
      (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'previous_invalid',
    )
    assert.equal(await admin.type(keyOf(bogus)), 'set')
    assert.equal((await liveKeys()).length, 0)
  })

  it('two concurrent replacements of the same previous session: exactly one wins, the other gets a conflict (50 rounds)', async () => {
    await reset()
    const a = await makeStore()
    const b = await makeStore()
    const c = await makeStore()

    for (let round = 0; round < 50; round++) {
      const previous = await a.store.create(USER)
      const results = await Promise.allSettled([a.store.replace(USER, previous.sessionId), b.store.replace(USER, previous.sessionId), c.store.replace(USER, previous.sessionId)])
      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')

      assert.equal(fulfilled.length, 1, `round ${round}: exactly one replacement succeeds`)
      assert.ok(rejected.every((r) => r.reason instanceof SessionReplacementConflictError), `round ${round}: the losers get a conflict, not an infrastructure error`)

      const winner = (fulfilled[0] as PromiseFulfilledResult<{ sessionId: string }>).value.sessionId
      assert.deepEqual(await liveKeys(), [keyOf(winner)], `round ${round}: exactly one valid session remains`)
      await admin.flushdb()
    }
  })

  it('the script is idempotent when the same attempt is resent, and rejects a different attempt on the same previous', async () => {
    await reset()
    const { redis, store } = await makeStore()
    const previous = await store.create(USER)
    const newId = 'B'.repeat(43)
    const payload = JSON.stringify({ userId: USER, createdAt: 1, expiresAt: 2 })
    const call = (id: string) =>
      (redis as unknown as { replaceSession: (...a: unknown[]) => Promise<unknown> }).replaceSession(keyOf(id), keyOf(previous.sessionId), guardOf(previous.sessionId), payload, TTL, hashSessionId(id), 120)

    assert.equal(await call(newId), 'OK')
    assert.equal(await call(newId), 'OK', 'a resend of the same attempt succeeds without side effects')
    assert.equal(await call('C'.repeat(43)), 'CONFLICT', 'a different attempt on the same previous is a conflict')
    assert.deepEqual(await liveKeys(), [keyOf(newId)])
  })
})

describe('transport failures during replacement (real Redis behind a TCP proxy)', { skip }, () => {
  let proxy: TcpProxy

  before(async () => {
    if (skip) return
    proxy = await startTcpProxy(infra.port)
  })
  after(async () => {
    await proxy?.close()
  })

  const proxied = (options: StoreOptions = {}) => makeStore({ ...options, port: proxy.port })
  const preload = async (redis: Redis) => {
    // Evita o NOSCRIPT inicial: o primeiro EVALSHA é exatamente o comando que o proxy intercepta.
    await redis.script('LOAD', REPLACE_SESSION_SCRIPT)
  }

  it('connection dropped BEFORE the command reaches Redis, no auto-resend: nothing applied, verified as not-applied (503), previous preserved', async () => {
    await reset()
    const { redis, store } = await proxied({ autoResend: false })
    await preload(redis)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'drop-before' })
    await assert.rejects(
      () => store.replace(USER, previous.sessionId),
      (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'not_applied',
    )

    assert.equal(proxy.fired() > 0, true, 'the fault really fired')
    assert.deepEqual(await liveKeys(), [keyOf(previous.sessionId)])
    assert.equal(await admin.exists(guardOf(previous.sessionId)), 0)
  })

  it('connection dropped BEFORE the command reaches Redis, with auto-resend: ioredis resends and the replacement completes once', async () => {
    await reset()
    const { redis, store } = await proxied({ autoResend: true })
    await preload(redis)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'drop-before' })
    const next = await store.replace(USER, previous.sessionId)

    assert.deepEqual(await liveKeys(), [keyOf(next.sessionId)], 'one valid session; the previous is gone')
  })

  it('reply LOST after Redis executed the script, no auto-resend: state is verified (new + previous gone + guard) and the replacement is confirmed', async () => {
    await reset()
    const { redis, store } = await proxied({ autoResend: false })
    await preload(redis)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'drop-after' })
    const next = await store.replace(USER, previous.sessionId)

    assert.equal(await isLive(store, next.sessionId), true)
    assert.equal(await isLive(store, previous.sessionId), false)
    assert.equal(await admin.get(guardOf(previous.sessionId)), hashSessionId(next.sessionId))
    assert.deepEqual(await liveKeys(), [keyOf(next.sessionId)])
  })

  it('reply LOST after Redis executed the script, with auto-resend: the idempotent resend does not create a second session', async () => {
    await reset()
    const { redis, store } = await proxied({ autoResend: true })
    await preload(redis)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'drop-after' })
    const next = await store.replace(USER, previous.sessionId)

    assert.deepEqual(await liveKeys(), [keyOf(next.sessionId)])
  })

  it('timeout while Redis already executed, and the verification reaches Redis: confirmed (success)', async () => {
    await reset()
    const { redis, store } = await proxied({ commandTimeout: 300, verifyDelaysMs: [0, 150, 400, 800] })
    await preload(redis)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'delay', ms: 700 })
    const next = await store.replace(USER, previous.sessionId)

    assert.deepEqual(await liveKeys(), [keyOf(next.sessionId)])
    assert.equal(await admin.get(guardOf(previous.sessionId)), hashSessionId(next.sessionId))
  })

  it('timeout and the verification ALSO fails: indeterminate -> 503-class error, never a success; the real state is documented', async () => {
    await reset()
    const { redis, store } = await proxied({ commandTimeout: 200, verifyDelaysMs: [0, 20] })
    await preload(redis)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'delay', ms: 1500 })
    await assert.rejects(
      () => store.replace(USER, previous.sessionId),
      (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'unverified',
    )

    // Real limit (documented): Redis DID execute. The previous session is gone and the new one exists, but nobody
    // received its id (no cookie was issued), so it is unreachable. Availability loss only: the user logs in again.
    const live = await liveKeys()
    assert.equal(live.length, 1)
    assert.notEqual(live[0], keyOf(previous.sessionId))
    await new Promise((resolve) => setTimeout(resolve, 1500))
  })
})

describe('classifyReplacement (pure)', () => {
  const record = (over: Record<string, unknown> = {}) => JSON.stringify({ userId: USER, createdAt: 10, expiresAt: 20, ...over })
  const expected = { userId: USER, createdAt: 10, newHash: 'h1', expectPrevious: true }
  const sha = createHash('sha256').update('x').digest('hex')

  it('confirms only when the new record is the expected one, the previous is gone and the guard is this attempt', () => {
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: null, guardRaw: 'h1' }, expected), 'confirmed')
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: '', guardRaw: 'h1' }, expected), 'confirmed')
  })

  it('the mere existence of the new key proves nothing', () => {
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: record(), guardRaw: null }, expected), 'inconsistent')
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: null, guardRaw: null }, expected), 'inconsistent')
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: null, guardRaw: sha }, expected), 'inconsistent')
    assert.equal(classifyReplacement({ newRaw: record({ userId: 'other' }), previousRaw: null, guardRaw: 'h1' }, expected), 'inconsistent')
    assert.equal(classifyReplacement({ newRaw: 'garbage', previousRaw: null, guardRaw: 'h1' }, expected), 'inconsistent')
  })

  it('absent new key means not applied', () => {
    assert.equal(classifyReplacement({ newRaw: null, previousRaw: record(), guardRaw: null }, expected), 'not-applied')
  })

  it('without a previous session only the new record is checked', () => {
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: null, guardRaw: null }, { ...expected, expectPrevious: false }), 'confirmed')
  })
})
