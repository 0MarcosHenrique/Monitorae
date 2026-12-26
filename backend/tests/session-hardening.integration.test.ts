/**
 * Prompt 01B.9 — endurecimento do SKY-01 sobre um Redis 7 DESCARTÁVEL real (nada de mock de Redis):
 * concorrência de substituições, expiração do marcador, login após revogação/expiração, reenvio automático
 * desativado, resultado indeterminado, igualdade exata do payload e expiração absoluta.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import Redis from 'ioredis'
import {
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
const USER = 'user-hardening'
const COUNTER = 'zz:script-executions'

let infra: TestRedis
let admin: Redis
let proxy: TcpProxy
const opened: Redis[] = []

before(async () => {
  if (skip) return
  infra = await startTestRedis()
  admin = new Redis({ host: '127.0.0.1', port: infra.port, password: infra.password })
  proxy = await startTcpProxy(infra.port)
})

after(async () => {
  for (const client of opened) client.disconnect()
  admin?.disconnect()
  await proxy?.close()
  infra?.cleanup()
})

type Opts = { port?: number; autoResend?: boolean; commandTimeout?: number; now?: () => number; script?: string; verifyDelaysMs?: number[] }

// Mesmas opções do app (offline queue desligada, 1 retry por requisição, timeouts curtos); autoResend e timeout ajustáveis.
const makeStore = async ({ port = infra.port, autoResend = false, commandTimeout = 2000, now, script, verifyDelaysMs }: Opts = {}) => {
  const redis = new Redis({
    host: '127.0.0.1',
    port,
    password: infra.password,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: autoResend,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout,
  })
  redis.on('error', () => undefined)
  opened.push(redis)
  await new Promise<void>((resolve) => (redis.status === 'ready' ? resolve() : redis.once('ready', () => resolve())))

  return { redis, store: createSessionStore({ redis: withSessionScripts(redis, script), ttlSeconds: TTL, now, verifyDelaysMs }) }
}

const keyOf = (id: string) => `${SESSION_KEY_PREFIX}${hashSessionId(id)}`
const guardOf = (id: string) => `${REPLACEMENT_GUARD_PREFIX}${hashSessionId(id)}`
const live = async () => {
  const out: string[] = []
  for (const key of await admin.keys(`${SESSION_KEY_PREFIX}*`)) if ((await admin.type(key)) === 'string' && (await admin.get(key))) out.push(key)
  return out.sort()
}
const reset = () => admin.flushdb()

// Script de teste = o script REAL com um contador de execuções no início (nenhuma outra alteração).
const COUNTING_SCRIPT = `redis.call('INCR', '${COUNTER}')\n${REPLACE_SESSION_SCRIPT}`

describe('SKY-01: the app configures the sessions Redis client without automatic resend', () => {
  it('app.ts disables autoResendUnfulfilledCommands for the dedicated sessions client', () => {
    const source = readFileSync(path.resolve(__dirname, '..', 'src', 'app.ts'), 'utf8')
    const block = source.slice(source.indexOf("createRedisClient('sessions'"), source.indexOf('createSessionStore({'))

    assert.match(block, /autoResendUnfulfilledCommands:\s*false/)
    assert.match(block, /enableOfflineQueue:\s*false/)
  })
})

describe('SKY-01: real Redis hardening', { skip }, () => {
  it('N concurrent replacements of the same previous session: exactly one wins, the others conflict, one live session remains', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)

    const results = await Promise.allSettled(Array.from({ length: 12 }, () => store.replace(USER, previous.sessionId)))
    const winners = results.filter((r) => r.status === 'fulfilled')
    const conflicts = results.filter((r) => r.status === 'rejected' && r.reason instanceof SessionReplacementConflictError)

    assert.equal(winners.length, 1)
    assert.equal(conflicts.length, 11)
    assert.deepEqual(await live(), [keyOf((winners[0] as PromiseFulfilledResult<{ sessionId: string }>).value.sessionId)])
  })

  it('after the marker expires a SECOND replacement from the same stale previous creates another session (documented bound: needs valid credentials and >120 s)', async () => {
    await reset()
    const { store } = await makeStore()
    const previous = await store.create(USER)
    const first = await store.replace(USER, previous.sessionId)

    await assert.rejects(() => store.replace(USER, previous.sessionId), SessionReplacementConflictError)
    await admin.del(guardOf(previous.sessionId)) // = marcador expirado (TTL de 120 s)

    const second = await store.replace(USER, previous.sessionId)

    assert.deepEqual(await live(), [keyOf(first.sessionId), keyOf(second.sessionId)].sort())
  })

  it('login with a stale cookie after revocation or expiry still works (OK_NO_PREVIOUS is a legitimate flow, not rejected)', async () => {
    await reset()
    const { store } = await makeStore()
    const revoked = await store.create(USER)
    await store.revoke(revoked.sessionId)
    const afterRevocation = await store.replace(USER, revoked.sessionId)

    const expired = await store.create(USER)
    await admin.del(keyOf(expired.sessionId)) // = chave expirada no Redis
    const afterExpiry = await store.replace(USER, expired.sessionId)

    assert.equal((await store.get(afterRevocation.sessionId))?.userId, USER)
    assert.equal((await store.get(afterExpiry.sessionId))?.userId, USER)
    assert.equal((await live()).length, 2)
  })

  it('absolute expiry is preserved: a session past its payload expiresAt is refused even if the Redis key is still alive', async () => {
    await reset()
    let clock = 1_000_000
    const { store } = await makeStore({ now: () => clock })
    const session = await store.create(USER)

    assert.notEqual(await store.get(session.sessionId), null)
    clock += TTL * 1000 + 1

    assert.equal(await admin.exists(keyOf(session.sessionId)), 1, 'the key is still alive in Redis')
    assert.equal(await store.get(session.sessionId), null)
  })

  it('reply lost AFTER execution: with autoResend=false the script runs exactly once (no hidden resend) and the state is verified; with autoResend=true ioredis resends (2 executions) and the replay stays idempotent', async () => {
    for (const autoResend of [false, true]) {
      await reset()
      const { redis, store } = await makeStore({ port: proxy.port, autoResend, script: COUNTING_SCRIPT })
      await redis.script('LOAD', COUNTING_SCRIPT)
      const previous = await store.create(USER)

      proxy.arm({ kind: 'drop-after' })
      const next = await store.replace(USER, previous.sessionId)

      assert.deepEqual(await live(), [keyOf(next.sessionId)], `autoResend=${autoResend}: one live session`)
      assert.equal(Number(await admin.get(COUNTER)), autoResend ? 2 : 1, `autoResend=${autoResend}: script executions`)
    }
  })

  it('connection dropped BEFORE execution with autoResend=false: nothing runs, nothing is applied, the previous session is untouched (not_applied)', async () => {
    await reset()
    const { redis, store } = await makeStore({ port: proxy.port, autoResend: false, script: COUNTING_SCRIPT })
    await redis.script('LOAD', COUNTING_SCRIPT)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'drop-before' })
    await assert.rejects(
      () => store.replace(USER, previous.sessionId),
      (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'not_applied',
    )

    assert.equal(await admin.get(COUNTER), null)
    assert.deepEqual(await live(), [keyOf(previous.sessionId)])
  })

  it('timeout AFTER Redis executed, verification reaches Redis: confirmed; the late reply never produces a second session', async () => {
    await reset()
    const { redis, store } = await makeStore({ port: proxy.port, commandTimeout: 300, verifyDelaysMs: [0, 150, 400, 800], script: COUNTING_SCRIPT })
    await redis.script('LOAD', COUNTING_SCRIPT)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'delay', ms: 700 })
    const next = await store.replace(USER, previous.sessionId)
    await new Promise((resolve) => setTimeout(resolve, 900))

    assert.deepEqual(await live(), [keyOf(next.sessionId)])
    assert.equal(Number(await admin.get(COUNTER)), 1)
  })

  it('indeterminate result (timeout and verification fail): error without a session id, never a success, and no later extra session appears', async () => {
    await reset()
    const { redis, store } = await makeStore({ port: proxy.port, commandTimeout: 200, verifyDelaysMs: [0, 20], script: COUNTING_SCRIPT })
    await redis.script('LOAD', COUNTING_SCRIPT)
    const previous = await store.create(USER)

    proxy.arm({ kind: 'delay', ms: 1500 })
    await assert.rejects(
      () => store.replace(USER, previous.sessionId),
      (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'unverified',
    )
    await new Promise((resolve) => setTimeout(resolve, 1700))

    assert.equal(Number(await admin.get(COUNTER)), 1, 'executed exactly once')
    const sessions = await live()
    assert.equal(sessions.length, 1, 'one unreachable session; the previous one is gone (availability loss only)')
    assert.notEqual(sessions[0], keyOf(previous.sessionId))
  })
})
