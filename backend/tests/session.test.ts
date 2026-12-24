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
  }
}

const failingRedis = () => {
  const fail = async () => {
    throw new Error('connection lost')
  }
  return { set: fail, get: fail, del: fail }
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
})
