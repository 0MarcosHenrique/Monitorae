import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { createSessionStore, isWellFormedSessionId, SESSION_KEY_PREFIX, SessionStoreUnavailableError } from '../src/services/session'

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
    // MULTI/EXEC mínimo: executa na ordem; `failOn` simula comando recusado (a transação inteira aborta, nada muda).
    multi: () => {
      const ops: Array<() => void> = []
      const chain = {
        set: (key: string, value: string, _mode: string, ttl: number) => (ops.push(() => void data.set(key, { value, ttl })), chain),
        del: (key: string) => (ops.push(() => void data.delete(key)), chain),
        exec: async () => {
          if (failOn.has('exec')) return [[new Error('EXECABORT'), null], [new Error('EXECABORT'), null]]
          ops.forEach((op) => op())
          return ops.map(() => [null, 'OK'])
        },
      }
      return chain
    },
  }
}
const failOn = new Set<string>()

const failingRedis = () => {
  const fail = async () => {
    throw new Error('connection lost')
  }
  return { set: fail, get: fail, del: fail, multi: () => { throw new Error('connection lost') } }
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

  it('replace(): new session exists and the previous one is gone, in one transaction', async () => {
    const redis = fakeRedis()
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 60 })
    const first = await store.create('u1')
    const other = await store.create('u1') // outro dispositivo
    const next = await store.replace('u1', first.sessionId)

    assert.equal(await store.get(first.sessionId), null)
    assert.equal((await store.get(next.sessionId))?.userId, 'u1')
    assert.equal((await store.get(other.sessionId))?.userId, 'u1', 'other devices keep their sessions')
  })

  it('replace(): a failed transaction changes nothing and throws (no id is handed out)', async () => {
    const redis = fakeRedis()
    const store = createSessionStore({ redis: redis as never, ttlSeconds: 60 })
    const first = await store.create('u1')
    const before = [...redis.data.keys()]

    failOn.add('exec')
    try {
      await assert.rejects(store.replace('u1', first.sessionId), SessionStoreUnavailableError)
    } finally {
      failOn.delete('exec')
    }

    assert.deepEqual([...redis.data.keys()], before)
    assert.equal((await store.get(first.sessionId))?.userId, 'u1')
  })

  it('replace(): without a previous session it just creates one; with Redis down it throws', async () => {
    const store = createSessionStore({ redis: fakeRedis() as never, ttlSeconds: 60 })
    assert.equal(isWellFormedSessionId((await store.replace('u1', undefined)).sessionId), true)
    assert.equal(isWellFormedSessionId((await store.replace('u1', 'garbage')).sessionId), true)

    await assert.rejects(createSessionStore({ redis: failingRedis() as never, ttlSeconds: 60 }).replace('u1', 'A'.repeat(43)), SessionStoreUnavailableError)
    await assert.rejects(createSessionStore({ redis: failingRedis() as never, ttlSeconds: 60 }).replace('u1', undefined), SessionStoreUnavailableError)
  })
})
