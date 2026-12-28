import { randomUUID } from 'node:crypto'
import type Redis from 'ioredis'

/**
 * Slots de execução por usuário, com DONO e lease individual (01C.6).
 *
 * Estrutura: um ZSET por usuário (`monitorae:worker:slots:<userId>`); cada membro é o token único de UMA execução e o
 * score é o instante (ms, relógio do Redis) em que o lease dela expira.
 *
 *  - acquire (Lua, atômico): remove leases vencidos, recusa se já há `limit` leases válidos, senão registra o token.
 *    Uma tentativa RECUSADA não escreve nada: não renova o lease de ninguém (o bug A do 01C.5.1 vinha de renovar o TTL
 *    da chave a cada tentativa negada).
 *  - renew (Lua): só renova se o token ainda existe E não venceu. Devolve 0 quando o lease foi perdido.
 *  - release (Lua): remove SÓ o token da execução; um job antigo nunca libera o slot de outro (bug B).
 *
 * TTL sozinho não garante exclusão mútua: se o lease vence com a operação ainda rodando, outro job pode receber o slot.
 * Por isso `run` mantém um timer local do lease (renovado a cada heartbeat) e ABORTA a operação (AbortSignal) quando o
 * lease é perdido, quando o Redis fica inalcançável até o lease vencer ou quando o teto de posse é atingido. Assim a
 * operação deixa de consumir rede antes (ou logo depois) de o slot ser concedido a outra execução.
 */
const ACQUIRE = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[3]) then return 0 end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[2]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`
const RENEW = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local score = redis.call('ZSCORE', KEYS[1], ARGV[1])
if not score then return 0 end
if tonumber(score) <= now then
  redis.call('ZREM', KEYS[1], ARGV[1])
  return 0
end
redis.call('ZADD', KEYS[1], 'XX', now + tonumber(ARGV[2]), ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`
const RELEASE = `return redis.call('ZREM', KEYS[1], ARGV[1])`

export type SlotLease = { userId: string; token: string }

export type SlotOptions = { limit: number; leaseMs: number; renewMs: number; maxHoldMs: number }

export type SlotRun<T> = { acquired: true; value: T; leaseLost: boolean } | { acquired: false }

export const slotKey = (userId: string) => `monitorae:worker:slots:${userId}`

export const createUserSlots = (redis: Redis, options: SlotOptions, onWarning: (event: string, details?: Record<string, unknown>) => void = () => undefined) => {
  const acquire = async (userId: string): Promise<SlotLease | null> => {
    const token = randomUUID()
    const granted = await redis.eval(ACQUIRE, 1, slotKey(userId), token, options.leaseMs, options.limit)

    return granted === 1 ? { userId, token } : null
  }
  const renew = async (lease: SlotLease) => (await redis.eval(RENEW, 1, slotKey(lease.userId), lease.token, options.leaseMs)) === 1
  const release = async (lease: SlotLease) => (await redis.eval(RELEASE, 1, slotKey(lease.userId), lease.token)) === 1

  /**
   * Executa `operation` com um slot do usuário. `signal` é abortado se o lease for perdido (outra execução pode ter
   * recebido o slot) ou se o teto de posse for atingido; a operação deve respeitá-lo e encerrar a rede.
   */
  const run = async <T>(userId: string, operation: (signal: AbortSignal) => Promise<T>): Promise<SlotRun<T>> => {
    const requestedAt = Date.now()
    const lease = await acquire(userId)

    if (!lease) {
      return { acquired: false }
    }

    const controller = new AbortController()
    let leaseLost = false
    let localExpiry = requestedAt + options.leaseMs
    let expiryTimer: NodeJS.Timeout | undefined
    let stopped = false
    const lose = (reason: string) => {
      if (leaseLost || stopped) return

      leaseLost = true
      onWarning('slot-lease-lost', { reason })
      controller.abort(new Error(`slot lease lost: ${reason}`))
    }
    const armExpiry = () => {
      clearTimeout(expiryTimer)
      expiryTimer = setTimeout(() => lose('lease-expired-locally'), Math.max(localExpiry - Date.now(), 0))
    }

    armExpiry()

    const heartbeat = setInterval(async () => {
      if (stopped || leaseLost) return

      if (Date.now() - requestedAt >= options.maxHoldMs) {
        // Teto de posse: para de renovar; o lease vence e a operação é abortada no timer local.
        return
      }

      const sentAt = Date.now()

      try {
        if (await renew(lease)) {
          // Conservador: conta o prazo a partir do ENVIO do comando, nunca da resposta.
          localExpiry = sentAt + options.leaseMs
          armExpiry()
        } else {
          lose('renew-rejected')
        }
      } catch {
        // Redis inalcançável: mantém o prazo anterior; o timer local aborta se o lease vencer sem renovação.
      }
    }, options.renewMs)

    try {
      return { acquired: true, value: await operation(controller.signal), leaseLost }
    } finally {
      stopped = true
      clearInterval(heartbeat)
      clearTimeout(expiryTimer)
      await release(lease).catch(() => onWarning('slot-release-failed'))
    }
  }

  return { acquire, renew, release, run }
}

export type UserSlots = ReturnType<typeof createUserSlots>
