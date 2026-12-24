import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { createSessionStore, isWellFormedSessionId, SESSION_KEY_PREFIX, SessionReplacementConflictError, SessionStoreUnavailableError } from '../src/services/session'

// Redis falso em memória: só o necessário para o armazenamento de sessões.
const fakeRedis = () => {
  const data = new Map<string, { value: string; ttl: number }>()

  return {
    data,
    set: async (key: string, value: string, _mode: string, ttl: number) => {
      data.set(key, { value, ttl })
      return 'OK'
    },
    get: async (key: string) => data.get(key)?.value ?? null,
    del: async (key: string) => (data.delete(key) ? 1 : 0),
    unlink: async (key: string) => (data.delete(key) ? 1 : 0),
    mget: async (...keys: string[]) => keys.map((key) => data.get(key)?.value ?? null),
    // UNIDADE: simula só o CONTRATO de respostas do script (OK/CONFLICT/ERR_*). O comportamento real do script Lua
    // (compensação, concorrência, ACL, quedas) é provado em tests/session-replace.integration.test.ts, em Redis real.
    replaceSession: async (newKey: string, previousKey: string, _guardKey: string, payload: string, ttl: number) => {
      if (scripted.status !== 'OK') return scripted.status
      data.set(newKey, { value: payload, ttl })
      data.delete(previousKey)
      return 'OK'
    },
  }
}
const scripted = { status: 'OK' as unknown }

const failingRedis = () => {
  const fail = async () => {
    throw new Error('connection lost')
  }
  return { set: fail, get: fail, del: fail, unlink: fail, mget: fail, replaceSession: fail }
}

describe('session store', () => {
  it('creates 256-bit opaque ids, unique per session', async () => {
    const store = createSessionStore({ redis: fakeRedis() as never, ttlSeconds: 60 })
    const ids = new Set<string>()

    for (let i = 0; i < 50; i++) {
      const { sessionId } = await store.create('u1')
      assert.equal(isWellFormedSessionId(sessionId), true)
      assert.equal(Buffer.from(sessionId, 'base64url').length, 32)
      ids.add(sessionId)
    }

    assert.equal(ids.size, 50)
  })

  it('stores only the SHA-256 of the id plus minimal metadata, with the TTL set once', async () => {
    const redis = fakeRedis()
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 120, now: () => 1_000_000 })
    const { sessionId } = await store.create('user-1')
    const expectedKey = `${SESSION_KEY_PREFIX}${createHash('sha256').update(sessionId).digest('hex')}`

    assert.deepEqual([...redis.data.keys()], [expectedKey])
    assert.ok(![...redis.data.keys()].some((key) => key.includes(sessionId)))
    assert.deepEqual(JSON.parse(redis.data.get(expectedKey)!.value), { userId: 'user-1', createdAt: 1_000_000, expiresAt: 1_120_000 })
    assert.equal(redis.data.get(expectedKey)!.ttl, 120)
  })

  it('reads a valid session, and rejects after the absolute expiry even if the key lingers', async () => {
    let now = 1_000_000
    const store = createSessionStore({ redis: fakeRedis() as never, ttlSeconds: 60, now: () => now })
    const { sessionId } = await store.create('u1')

    assert.equal((await store.get(sessionId))?.userId, 'u1')
    now += 61_000
    assert.equal(await store.get(sessionId), null)
  })

  it('revokes sessions', async () => {
    const store = createSessionStore({ redis: fakeRedis() as never, ttlSeconds: 60 })
    const { sessionId } = await store.create('u1')

    await store.revoke(sessionId)
    assert.equal(await store.get(sessionId), null)
  })

  it('treats malformed ids and corrupted records as no session without touching Redis for bad ids', async () => {
    const redis = fakeRedis()
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 60 })

    for (const value of [undefined, null, 42, '', 'short', 'a'.repeat(44), `${'a'.repeat(42)}!`, {}]) {
      assert.equal(await store.get(value), null)
    }

    const { sessionId } = await store.create('u1')
    redis.data.set(`${SESSION_KEY_PREFIX}${createHash('sha256').update(sessionId).digest('hex')}`, { value: 'not json', ttl: 1 })
    assert.equal(await store.get(sessionId), null)
  })

  it('fails closed when Redis is unavailable', async () => {
    const store = createSessionStore({ redis: failingRedis() as never, ttlSeconds: 60 })
    const id = 'A'.repeat(43)

    await assert.rejects(store.create('u1'), SessionStoreUnavailableError)
    await assert.rejects(store.get(id), SessionStoreUnavailableError)
    await assert.rejects(store.revoke(id), SessionStoreUnavailableError)
  })

  it('replace() [unit, fake redis]: new session exists, the previous one is gone, other devices keep theirs', async () => {
    const redis = fakeRedis()
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 60 })
    const first = await store.create('u1')
    const other = await store.create('u1') // outro dispositivo
    const next = await store.replace('u1', first.sessionId)

    assert.equal(await store.get(first.sessionId), null)
    assert.equal((await store.get(next.sessionId))?.userId, 'u1')
    assert.equal((await store.get(other.sessionId))?.userId, 'u1', 'other devices keep their sessions')
  })

  it('replace() [unit]: every script status that is not a success maps to a typed error and hands out no id', async () => {
    const redis = fakeRedis()
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 60 })
    const first = await store.create('u1')
    const expectations: Array<[string, string]> = [
      ['ERR_SET', 'set_failed'],
      ['ERR_EXISTS', 'set_failed'],
      ['ERR_PREVIOUS_TYPE', 'previous_invalid'],
      ['ERR_GUARD', 'guard_failed_compensated'],
      ['ERR_GUARD_COMPENSATED', 'guard_failed_compensated'],
      ['ERR_DEL_COMPENSATED', 'revoke_failed_compensated'],
      ['ERR_COMP', 'compensation_failed'],
      ['ERR_REPLAY_GONE', 'replay_revoked'],
      ['ERR_REPLAY_INCOMPLETE', 'replay_incomplete'],
      ['ERR_REPLAY_INCONSISTENT', 'state_inconsistent'],
      ['ERR_INCONSISTENT', 'state_inconsistent'],
      ['ERR_REPLAY_READ', 'rejected'],
      ['something-unknown', 'rejected'],
    ]

    for (const [status, reason] of expectations) {
      scripted.status = status
      await assert.rejects(store.replace('u1', first.sessionId), (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === reason, status)
    }

    scripted.status = 'CONFLICT'
    await assert.rejects(store.replace('u1', first.sessionId), SessionReplacementConflictError)
    scripted.status = 'OK'
    assert.equal((await store.get(first.sessionId))?.userId, 'u1', 'the previous session is untouched')
  })

  it('replace() [unit]: without a usable previous it just creates a session; with Redis down it throws (verification also fails -> unverified)', async () => {
    const store = createSessionStore({ redis: fakeRedis() as never, ttlSeconds: 60 })
    assert.equal(isWellFormedSessionId((await store.replace('u1', undefined)).sessionId), true)
    assert.equal(isWellFormedSessionId((await store.replace('u1', 'garbage')).sessionId), true)

    const down = createSessionStore({ redis: failingRedis() as never, ttlSeconds: 60, verifyDelaysMs: [0] })
    await assert.rejects(down.replace('u1', 'A'.repeat(43)), (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'unverified')
    await assert.rejects(down.replace('u1', undefined), (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'unverified')
  })
})

describe('store cleanup never removes a key that is not provably this attempt\'s (unit, scripted fake)', () => {
  // Erro de transporte na troca + releitura que dá o veredito 'inconsistent' (nova presente, anterior ainda presente).
  const run = async (valueAtCleanup: (ownPayload: string) => string | null) => {
    const unlinked: string[] = []
    const NOW = 5_000
    const own = JSON.stringify({ userId: 'u1', createdAt: NOW, expiresAt: NOW + 60_000 })
    const redis = {
      set: async () => 'OK',
      get: async () => valueAtCleanup(own),
      del: async () => 1,
      unlink: async (key: string) => (unlinked.push(key), 1),
      mget: async () => [own, own, null], // nova válida + anterior presente + sem marcador -> 'inconsistent'
      replaceSession: async () => {
        throw new Error('connection lost')
      },
    }
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 60, now: () => NOW, verifyDelaysMs: [0] })

    await assert.rejects(store.replace('u1', 'A'.repeat(43)), (e: unknown) => e instanceof SessionStoreUnavailableError && e.reason === 'inconsistent')

    return unlinked
  }

  it('removes the NEW key when its content is exactly this attempt\'s payload', async () => {
    assert.equal((await run((own) => own)).length, 1)
  })

  it('does NOT remove a key whose content differs (inconsistent or written by another operation)', async () => {
    assert.deepEqual(await run(() => JSON.stringify({ userId: 'someone-else', createdAt: 1, expiresAt: 2 })), [])
    assert.deepEqual(await run(() => ''), [])
    assert.deepEqual(await run(() => null), [])
  })
})
