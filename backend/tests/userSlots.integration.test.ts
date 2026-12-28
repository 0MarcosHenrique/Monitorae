/**
 * Slots de execução com dono e lease (01C.6) contra um Redis DESCARTÁVEL real (scripts Lua reais, vários clientes que
 * fazem o papel de workers diferentes). Cobre os achados A e B do 01C.5.1: slot fantasma que nunca expira e liberação
 * por quem não é dono. Os leases usam prazos curtos só nestes testes (a configuração de produção está em LIMITS).
 */
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import Redis from 'ioredis'
import { createUserSlots, slotKey } from '../src/workers/userSlots'
import { dockerAvailable, startTestRedis, type TestRedis } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let infra: TestRedis
const clients: Redis[] = []
const client = () => {
  const redis = new Redis({ host: '127.0.0.1', port: infra.port, password: infra.password, maxRetriesPerRequest: 1 })

  redis.on('error', () => undefined)
  clients.push(redis)

  return redis
}
let userCounter = 0
const newUser = () => `user-${++userCounter}`
const slots = (redis: Redis, overrides: Partial<{ limit: number; leaseMs: number; renewMs: number; maxHoldMs: number }> = {}) =>
  createUserSlots(redis, { limit: 2, leaseMs: 1500, renewMs: 400, maxHoldMs: 60_000, ...overrides })

before(async () => {
  if (!skip) infra = await startTestRedis()
})

after(() => {
  for (const redis of clients) redis.disconnect()
  if (!skip) infra.cleanup()
})

describe('owned slots: limit, expiry and ownership', { skip }, () => {
  it('grants at most the limit, and a denied attempt writes nothing', async () => {
    const redis = client()
    const s = slots(redis)
    const user = newUser()
    const a = await s.acquire(user)
    const b = await s.acquire(user)

    assert.ok(a && b && a.token !== b.token)

    const before = await redis.zrange(slotKey(user), 0, -1, 'WITHSCORES')

    assert.equal(await s.acquire(user), null)
    assert.equal(await s.acquire(user), null)
    assert.deepEqual(await redis.zrange(slotKey(user), 0, -1, 'WITHSCORES'), before, 'denied attempts changed the slots')
  })

  it('A: denied attempts do NOT keep an abandoned slot alive; it expires on its own lease', async () => {
    const redis = client()
    const s = slots(redis)
    const user = newUser()

    await s.acquire(user)
    await s.acquire(user) // dono "morreu": ninguém vai renovar nem liberar

    const started = Date.now()
    let granted = null

    // Outro job do mesmo usuário continua tentando a cada 150 ms (no bug, cada tentativa renovava o TTL).
    while (!granted && Date.now() - started < 5000) {
      granted = await s.acquire(user)
      if (!granted) await sleep(150)
    }

    assert.ok(granted, 'slot never became available')
    assert.ok(Date.now() - started <= 2300, `took ${Date.now() - started}ms (lease 1500ms)`)
  })

  it('B: a late release by an old execution cannot free a slot owned by a newer one', async () => {
    const redis = client()
    const s = slots(redis, { leaseMs: 800 })
    const user = newUser()
    const old1 = await s.acquire(user)
    const old2 = await s.acquire(user)

    await sleep(1000) // os dois leases antigos vencem (as execuções ainda "rodam")

    const new1 = await s.acquire(user)
    const new2 = await s.acquire(user)

    assert.ok(old1 && old2 && new1 && new2)
    assert.equal(await s.release(old1), false, 'old execution released a slot it does not own')
    assert.equal(await s.release(old2), false)
    assert.equal(await redis.zcard(slotKey(user)), 2)
    assert.equal(await s.acquire(user), null, 'limit of 2 was violated after a late release')
    assert.equal(await s.release(new1), true)
    assert.ok(await s.acquire(user))
  })

  it('renew keeps an active lease alive, rejects an expired one, and release is idempotent', async () => {
    const redis = client()
    const s = slots(redis, { leaseMs: 700 })
    const user = newUser()
    const lease = (await s.acquire(user))!

    for (let i = 0; i < 4; i++) {
      await sleep(300)
      assert.equal(await s.renew(lease), true)
    }

    await sleep(900)
    assert.equal(await s.renew(lease), false, 'an expired lease must not be revived')
    assert.equal(await s.release(lease), false)
  })

  it('5: many workers (separate Redis clients) racing for the same user never exceed the limit', async () => {
    const user = newUser()
    const workers = Array.from({ length: 4 }, () => slots(client(), { leaseMs: 20_000 }))
    const attempts = await Promise.all(Array.from({ length: 200 }, (_, i) => workers[i % 4].acquire(user)))

    assert.equal(attempts.filter(Boolean).length, 2)
  })

  it('users are isolated: one user at the limit does not block another', async () => {
    const s = slots(client())
    const a = newUser()
    const b = newUser()

    await s.acquire(a)
    await s.acquire(a)
    assert.equal(await s.acquire(a), null)
    assert.ok(await s.acquire(b))
  })
})

describe('run(): heartbeat, lease loss and Redis failures', { skip }, () => {
  it('keeps the slot while the operation is really running (longer than the lease) and releases it at the end', async () => {
    const redis = client()
    const s = slots(redis)
    const user = newUser()
    const outcome = await s.run(user, async (signal) => {
      await sleep(3500) // > 2x o lease: só sobrevive porque o heartbeat renova
      return signal.aborted
    })

    assert.deepEqual(outcome, { acquired: true, value: false, leaseLost: false })
    assert.equal(await redis.zcard(slotKey(user)), 0)
  })

  it('returns acquired:false at the limit without running the operation', async () => {
    const s = slots(client())
    const user = newUser()
    await s.acquire(user)
    await s.acquire(user)

    let ran = false

    assert.deepEqual(await s.run(user, async () => (ran = true)), { acquired: false })
    assert.equal(ran, false)
  })

  it('8: Redis unavailable while running: the operation is ABORTED before its lease can be given to someone else', async () => {
    const redis = client()
    const s = slots(redis)
    const control = client()
    const user = newUser()
    let abortedAt = 0
    const started = Date.now()

    await control.call('ACL', 'SETUSER', 'default', '-eval') // renovações passam a falhar; BullMQ/outros usam evalsha

    const acquiredBefore = await s.acquire(newUser()).catch(() => 'failed')

    assert.equal(acquiredBefore, 'failed', 'acquire must fail closed when Redis refuses the script')
    await control.call('ACL', 'SETUSER', 'default', '+eval')

    const run = s.run(user, async (signal) => {
      await control.call('ACL', 'SETUSER', 'default', '-eval')
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => ((abortedAt = Date.now()), resolve()), { once: true })
        setTimeout(resolve, 6000)
      })

      return signal.aborted
    })
    const outcome = await run

    await control.call('ACL', 'SETUSER', 'default', '+eval')
    assert.equal(outcome.acquired && outcome.value, true)
    assert.ok(abortedAt > 0 && abortedAt - started <= 1700, `aborted after ${abortedAt - started}ms (lease 1500ms)`)
    assert.equal(await redis.zcard(slotKey(user)), 0, 'failed release must still end with an expired/removed slot')
  })

  it('7: the lease is lost (taken over) while running: the operation is aborted and the new owner is untouched', async () => {
    const redis = client()
    const s = slots(redis, { leaseMs: 1500, renewMs: 300 })
    const user = newUser()
    const outcome = await s.run(user, async (signal) => {
      // Simula perda do lease: o slot some do Redis (ex.: expirou e foi reaproveitado).
      await redis.del(slotKey(user))
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
        setTimeout(resolve, 5000)
      })

      return signal.aborted
    })

    assert.equal(outcome.acquired && outcome.value, true)
    assert.equal(outcome.acquired && outcome.leaseLost, true)
  })

  it('the absolute hold limit stops renewals and aborts a stuck operation', async () => {
    const redis = client()
    const s = slots(redis, { leaseMs: 800, renewMs: 200, maxHoldMs: 1200 })
    const user = newUser()
    const started = Date.now()
    const outcome = await s.run(user, (signal) => new Promise<boolean>((resolve) => {
      signal.addEventListener('abort', () => resolve(true), { once: true })
      setTimeout(() => resolve(false), 8000)
    }))

    assert.equal(outcome.acquired && outcome.value, true)
    assert.ok(Date.now() - started < 3500)
    assert.equal(await redis.zcard(slotKey(user)), 0)
  })
})
