/**
 * Integração REAL da substituição de sessão (Prompt 01B.5): o script Lua e o createSessionStore reais,
 * um cliente ioredis com as MESMAS opções do app e um Redis 7 DESCARTÁVEL (container próprio, porta aleatória).
 * Falhas parciais são provocadas por ACL real do Redis (usuário dedicado; o usuário default nunca é alterado)
 * e falhas de transporte por um proxy TCP de loopback. Nada aqui é mock de Redis.
 */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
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
  const expected = { payload: JSON.stringify({ userId: USER, createdAt: 10, expiresAt: 20 }), newHash: 'h1', expectPrevious: true }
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

  it('requires the EXACT payload: a different expiresAt (or any formatting difference) is inconsistent', () => {
    assert.equal(classifyReplacement({ newRaw: record({ expiresAt: 21 }), previousRaw: null, guardRaw: 'h1' }, expected), 'inconsistent')
    assert.equal(classifyReplacement({ newRaw: record({ createdAt: 11 }), previousRaw: null, guardRaw: 'h1' }, expected), 'inconsistent')
    assert.equal(
      classifyReplacement({ newRaw: JSON.stringify({ expiresAt: 20, createdAt: 10, userId: USER }), previousRaw: null, guardRaw: 'h1' }, expected),
      'inconsistent',
    )
    assert.equal(
      classifyReplacement({ newRaw: record(), previousRaw: null, guardRaw: null }, { ...expected, expectPrevious: false }),
      'confirmed',
    )
    assert.equal(
      classifyReplacement({ newRaw: record({ expiresAt: 21 }), previousRaw: null, guardRaw: null }, { ...expected, expectPrevious: false }),
      'inconsistent',
    )
  })

  it('absent new key means not applied', () => {
    assert.equal(classifyReplacement({ newRaw: null, previousRaw: record(), guardRaw: null }, expected), 'not-applied')
  })

  it('without a previous session only the new record is checked', () => {
    assert.equal(classifyReplacement({ newRaw: record(), previousRaw: null, guardRaw: null }, { ...expected, expectPrevious: false }), 'confirmed')
  })
})

/* ------------------------------------------------------------------------------------------------------------
 * 01B.7 - reenvio idempotente: o marcador identifica a tentativa mas NUNCA prova sucesso (X1..X9 do relatório 01B.6).
 * Cada cenário imprime o estado das três chaves (NOVA / ANTERIOR / MARCADOR) por meio de asserções sobre `snap`.
 * ---------------------------------------------------------------------------------------------------------- */
type Attempt = { prev: string; next: string; payload: string }
type Shape = 'absent' | 'inert' | 'valid' | 'this-attempt' | 'other'

const newId = () => randomBytes(32).toString('base64url')
const makeAttempt = (prev: string, userId = USER): Attempt => ({
  prev,
  next: newId(),
  payload: JSON.stringify({ userId, createdAt: Date.now(), expiresAt: Date.now() + TTL * 1000 }),
})
const callScript = (redis: Redis, a: Attempt): Promise<unknown> =>
  (redis as unknown as { replaceSession: (...args: unknown[]) => Promise<unknown> }).replaceSession(
    keyOf(a.next),
    keyOf(a.prev),
    guardOf(a.prev),
    a.payload,
    TTL,
    hashSessionId(a.next),
    120,
  )
const shapeOf = (raw: string | null): Shape => (raw === null ? 'absent' : raw === '' ? 'inert' : 'valid')
const snap = async (a: Attempt) => {
  const marker = await admin.get(guardOf(a.prev))
  return {
    next: shapeOf(await admin.get(keyOf(a.next))),
    prev: shapeOf(await admin.get(keyOf(a.prev))),
    marker: (marker === null ? 'absent' : marker === '' ? 'inert' : marker === hashSessionId(a.next) ? 'this-attempt' : 'other') as Shape,
  }
}
const NO_FALLBACK = REPLACE_SESSION_SCRIPT.replace("if failed(r) then r = redis.pcall('SET', key, '', 'PX', 1) end", '')
const evalCalls = async () => {
  const info = await admin.info('commandstats')
  return Number(/cmdstat_evalsha:calls=(\d+)/.exec(info)?.[1] ?? 0) + Number(/cmdstat_eval:calls=(\d+)/.exec(info)?.[1] ?? 0)
}

describe('01B.7 idempotent replay: the marker identifies the attempt, it is never proof of success', { skip }, () => {
  const setup = async (script?: string) => {
    await reset()
    const { redis, store } = await makeStore({ script })
    const prev = (await store.create(USER)).sessionId
    const others = [(await store.create(USER)).sessionId, (await store.create(USER)).sessionId]
    return { redis, store, a: makeAttempt(prev), others }
  }
  const othersAlive = async (store: ReturnType<typeof createSessionStore>, others: string[]) => {
    for (const id of others) assert.equal(await isLive(store, id), true, "another device's session must be untouched")
  }

  it('X1 DEL refused: the failed attempt is undone and its marker removed; a resend is a fresh attempt, never OK', async () => {
    const { redis, store, a, others } = await setup()
    await denyDefaultless('del')
    try {
      assert.equal(await callScript(redis, a), 'ERR_DEL_COMPENSATED')
      assert.deepEqual(await snap(a), { next: 'absent', prev: 'valid', marker: 'absent' })
      assert.equal(await callScript(redis, a), 'ERR_DEL_COMPENSATED', 'the resend does not find a marker to trust')
      assert.deepEqual(await snap(a), { next: 'absent', prev: 'valid', marker: 'absent' })
    } finally {
      await allowAll()
    }
    await othersAlive(store, others)
  })

  it('X2 DEL and UNLINK refused: inert 1 ms mark only; the resend is again a failure, never OK', async () => {
    const { redis, store, a, others } = await setup()
    await denyDefaultless('del', 'unlink')
    try {
      assert.equal(await callScript(redis, a), 'ERR_DEL_COMPENSATED')
      assert.equal((await snap(a)).prev, 'valid')
      assert.equal(await callScript(redis, a), 'ERR_DEL_COMPENSATED')
      await new Promise((resolve) => setTimeout(resolve, 50))
      assert.deepEqual(await snap(a), { next: 'absent', prev: 'valid', marker: 'absent' })
    } finally {
      await allowAll()
    }
    await othersAlive(store, others)
  })

  it('X3 undo impossible: ERR_COMP, and the resend is STILL a failure (it used to answer OK); once undo works the resend cleans up', async () => {
    const { redis, store, a, others } = await setup(NO_FALLBACK)
    await denyDefaultless('del', 'unlink')
    try {
      assert.equal(await callScript(redis, a), 'ERR_COMP')
      assert.deepEqual(await snap(a), { next: 'valid', prev: 'valid', marker: 'this-attempt' }, 'documented indeterminate state: unreachable orphan + marker')
      assert.equal(await callScript(redis, a), 'ERR_COMP', 'a matching marker does not turn a failure into success')
      assert.equal((await snap(a)).prev, 'valid', 'the previous session was never revoked and is still valid')
    } finally {
      await allowAll()
    }
    // com o desfazer possível de novo, o reenvio da MESMA tentativa limpa o que é comprovadamente dela e continua falhando
    assert.equal(await callScript(redis, a), 'ERR_REPLAY_INCOMPLETE')
    assert.deepEqual(await snap(a), { next: 'absent', prev: 'valid', marker: 'absent' })
    await othersAlive(store, others)
  })

  it('X4 NEW revoked after success (logout elsewhere / global revocation): the resend fails and NEVER recreates the session', async () => {
    const { redis, store, a, others } = await setup()
    assert.equal(await callScript(redis, a), 'OK')
    assert.deepEqual(await snap(a), { next: 'valid', prev: 'absent', marker: 'this-attempt' })
    await store.revoke(a.next)

    assert.equal(await callScript(redis, a), 'ERR_REPLAY_GONE')
    assert.deepEqual(await snap(a), { next: 'absent', prev: 'absent', marker: 'this-attempt' }, 'not resurrected')
    await othersAlive(store, others)
  })

  it('X5 marker == this attempt, NEW matches, PREVIOUS still valid: never OK; NEW and marker are undone, PREVIOUS preserved', async () => {
    const { redis, store, a, others } = await setup()
    await admin.set(keyOf(a.next), a.payload, 'EX', TTL)
    await admin.set(guardOf(a.prev), hashSessionId(a.next), 'EX', 120)

    assert.equal(await callScript(redis, a), 'ERR_REPLAY_INCOMPLETE')
    assert.deepEqual(await snap(a), { next: 'absent', prev: 'valid', marker: 'absent' })
    await othersAlive(store, others)

    // a conta nunca fica presa: um novo login (nova tentativa) funciona
    const next = await store.replace(USER, a.prev)
    assert.equal(await isLive(store, next.sessionId), true)
    assert.equal(await isLive(store, a.prev), false)
  })

  it('X5b marker == this attempt, NEW absent, PREVIOUS valid: incomplete, the stale marker is cleared, PREVIOUS preserved', async () => {
    const { redis, store, a, others } = await setup()
    await admin.set(guardOf(a.prev), hashSessionId(a.next), 'EX', 120)

    assert.equal(await callScript(redis, a), 'ERR_REPLAY_INCOMPLETE')
    assert.deepEqual(await snap(a), { next: 'absent', prev: 'valid', marker: 'absent' })
    await othersAlive(store, others)
  })

  it('X5c marker == this attempt but NEW holds a DIFFERENT payload: inconsistency; nothing is overwritten or removed', async () => {
    const { redis, store, a, others } = await setup()
    const foreign = JSON.stringify({ userId: 'someone-else', createdAt: 1, expiresAt: Date.now() + 1e6 })
    await admin.set(keyOf(a.next), foreign, 'EX', TTL)
    await admin.set(guardOf(a.prev), hashSessionId(a.next), 'EX', 120)

    assert.equal(await callScript(redis, a), 'ERR_REPLAY_INCONSISTENT')
    assert.equal(await admin.get(keyOf(a.next)), foreign, 'the foreign value is exactly as it was')
    assert.deepEqual(await snap(a), { next: 'valid', prev: 'valid', marker: 'this-attempt' })

    // também com a anterior já ausente
    await admin.del(keyOf(a.prev))
    assert.equal(await callScript(redis, a), 'ERR_REPLAY_INCONSISTENT')
    assert.equal(await admin.get(keyOf(a.next)), foreign)
    await othersAlive(store, others)
  })

  it('X6 legitimate resend after a lost reply: OK with no side effects (nothing rewritten, TTLs not refreshed)', async () => {
    const { redis, store, a, others } = await setup()
    assert.equal(await callScript(redis, a), 'OK')
    const before = { next: await admin.pttl(keyOf(a.next)), marker: await admin.pttl(guardOf(a.prev)), keys: (await admin.keys('*')).length }
    await new Promise((resolve) => setTimeout(resolve, 30))

    assert.equal(await callScript(redis, a), 'OK')
    const after = { next: await admin.pttl(keyOf(a.next)), marker: await admin.pttl(guardOf(a.prev)), keys: (await admin.keys('*')).length }
    assert.ok(after.next <= before.next && after.marker <= before.marker, 'TTLs only went down')
    assert.equal(after.keys, before.keys)
    assert.deepEqual(await snap(a), { next: 'valid', prev: 'absent', marker: 'this-attempt' })
    await othersAlive(store, others)
  })

  it('X7 marker of ANOTHER attempt: PREVIOUS present -> the retry proceeds; PREVIOUS gone -> conflict; an inert marker does not block', async () => {
    const { redis, store, a, others } = await setup()
    await admin.set(guardOf(a.prev), hashSessionId(newId()), 'EX', 120)
    assert.equal(await callScript(redis, a), 'OK', 'a stale marker of a failed attempt does not block a retry while PREVIOUS exists')
    assert.deepEqual(await snap(a), { next: 'valid', prev: 'absent', marker: 'this-attempt' })

    const gone = makeAttempt(newId())
    await admin.set(guardOf(gone.prev), hashSessionId(newId()), 'EX', 120)
    assert.equal(await callScript(redis, gone), 'CONFLICT')
    assert.equal(await admin.exists(keyOf(gone.next)), 0)

    const inert = makeAttempt(newId())
    await admin.set(guardOf(inert.prev), '', 'PX', 5000)
    assert.equal(await callScript(redis, inert), 'OK_NO_PREVIOUS')
    await othersAlive(store, others)
  })

  it('three concurrent replacements, then resends of all of them: one winner (resend OK), the others conflict; one valid session; other devices intact (30 rounds)', async () => {
    await reset()
    const clients = [await makeStore(), await makeStore(), await makeStore()]
    for (let round = 0; round < 30; round++) {
      const prev = (await clients[0].store.create(USER)).sessionId
      const others = [(await clients[0].store.create(USER)).sessionId]
      const attempts = clients.map(() => makeAttempt(prev))
      const first = await Promise.all(clients.map((c, i) => callScript(c.redis, attempts[i])))
      const winners = first.map((r, i) => (r === 'OK' ? i : -1)).filter((i) => i >= 0)

      assert.equal(winners.length, 1, `round ${round}: one winner`)
      assert.deepEqual(first.filter((r) => r !== 'OK'), ['CONFLICT', 'CONFLICT'])

      const resent = await Promise.all(clients.map((c, i) => callScript(c.redis, attempts[i])))
      assert.deepEqual(resent.map((r, i) => (i === winners[0] ? 'OK' : 'CONFLICT')), resent, `round ${round}: the winner's resend is OK, the losers' resends stay conflicts`)
      assert.equal((await liveKeys()).length, 2, 'the winner + the other device')
      assert.equal(await isLive(clients[0].store, others[0]), true)
      await admin.flushdb()
    }
  })

  it('X8a end to end (store + ioredis auto-resend + LOST reply + DEL refused): the failure is reported, no id is handed out, PREVIOUS preserved', async () => {
    await reset()
    const proxy = await startTcpProxy(infra.port)
    try {
      const { redis, store } = await makeStore({ port: proxy.port, autoResend: true })
      await redis.script('LOAD', REPLACE_SESSION_SCRIPT)
      const prev = (await store.create(USER)).sessionId
      const other = (await store.create(USER)).sessionId

      await denyDefaultless('del')
      proxy.arm({ kind: 'drop-after' })
      try {
        await assert.rejects(
          () => store.replace(USER, prev),
          (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'revoke_failed_compensated',
        )
      } finally {
        await allowAll()
      }

      assert.equal(proxy.fired() > 0, true, 'the reply really was lost')
      assert.deepEqual(await liveKeys(), [keyOf(prev), keyOf(other)].sort(), 'no session was created; both existing sessions are intact')
    } finally {
      await proxy.close()
    }
  })

  it('X8b end to end with undo impossible (store + auto-resend + LOST reply): never success, PREVIOUS still valid (it used to report success)', async () => {
    await reset()
    const proxy = await startTcpProxy(infra.port)
    try {
      const warnings: string[] = []
      const { redis, store } = await makeStore({ port: proxy.port, autoResend: true, script: NO_FALLBACK, warnings })
      await redis.script('LOAD', NO_FALLBACK)
      const prev = (await store.create(USER)).sessionId
      const other = (await store.create(USER)).sessionId

      await denyDefaultless('del', 'unlink')
      proxy.arm({ kind: 'drop-after' })
      try {
        await assert.rejects(
          () => store.replace(USER, prev),
          (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'compensation_failed',
        )
      } finally {
        await allowAll()
      }

      assert.equal(proxy.fired() > 0, true)
      assert.ok(warnings.includes('session_compensation_failed'), 'sanitized warning emitted')
      assert.equal(await isLive(store, prev), true, 'PREVIOUS was never revoked')
      assert.equal(await isLive(store, other), true)
    } finally {
      await proxy.close()
    }
  })

  it('X8c end to end, lost reply on a SUCCESSFUL execution + auto-resend: one session, PREVIOUS gone, OTHER device intact', async () => {
    await reset()
    const proxy = await startTcpProxy(infra.port)
    try {
      const { redis, store } = await makeStore({ port: proxy.port, autoResend: true })
      await redis.script('LOAD', REPLACE_SESSION_SCRIPT)
      const prev = (await store.create(USER)).sessionId
      const other = (await store.create(USER)).sessionId

      proxy.arm({ kind: 'drop-after' })
      const next = await store.replace(USER, prev)

      assert.deepEqual(await liveKeys(), [keyOf(next.sessionId), keyOf(other)].sort())
    } finally {
      await proxy.close()
    }
  })

  it('X9 ioredis resends a command that already timed out client-side: executed twice at the server, still ONE session and ONE marker', async () => {
    await reset()
    const proxy = await startTcpProxy(infra.port)
    try {
      const { redis, store } = await makeStore({ port: proxy.port, autoResend: true, commandTimeout: 300, verifyDelaysMs: [0, 20] })
      await redis.script('LOAD', REPLACE_SESSION_SCRIPT)
      const prev = (await store.create(USER)).sessionId
      const other = (await store.create(USER)).sessionId
      const before = await evalCalls()

      proxy.arm({ kind: 'delay', ms: 1500 })
      await assert.rejects(
        () => store.replace(USER, prev),
        (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'unverified',
      )
      proxy.killConnections() // depois do timeout a conexão cai: o ioredis reconecta e reenvia
      await new Promise((resolve) => setTimeout(resolve, 1500))

      assert.ok((await evalCalls()) - before >= 2, 'the script ran again after the reconnect')
      assert.equal((await liveKeys()).length, 2, 'exactly one new session (+ the other device); PREVIOUS is gone')
      assert.equal((await admin.keys(`${REPLACEMENT_GUARD_PREFIX}*`)).length, 1, 'exactly one marker')
      assert.equal(await isLive(store, other), true)
    } finally {
      await proxy.close()
    }
  })
})
