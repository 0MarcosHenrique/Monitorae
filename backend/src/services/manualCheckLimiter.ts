import type Redis from 'ioredis'
import { LIMITS } from '../security/limits'

/**
 * Limite de checks manuais por usuário: janela fixa de 60 s em Redis. INCR + EXPIRE são atômicos (Lua), então uma
 * falha entre os dois comandos nunca deixa uma chave sem prazo. Falha fechada: se o Redis não responde, nega.
 */
const SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return { count, redis.call('TTL', KEYS[1]) }
`

export type ManualCheckDecision = { allowed: true } | { allowed: false; reason: 'rate_limited'; retryAfterSeconds: number } | { allowed: false; reason: 'unavailable' }

export const createManualCheckLimiter = (redis: Redis, options: { limit?: number; windowSeconds?: number } = {}) => {
  const limit = options.limit ?? LIMITS.manualChecksPerMinute
  const windowSeconds = options.windowSeconds ?? 60

  return async (userId: string): Promise<ManualCheckDecision> => {
    try {
      const [count, ttl] = (await redis.eval(SCRIPT, 1, `monitorae:ratelimit:manual-check:${userId}`, windowSeconds)) as [number, number]

      return count <= limit ? { allowed: true } : { allowed: false, reason: 'rate_limited', retryAfterSeconds: Math.max(ttl, 1) }
    } catch {
      return { allowed: false, reason: 'unavailable' }
    }
  }
}

export type ManualCheckLimiter = ReturnType<typeof createManualCheckLimiter>
