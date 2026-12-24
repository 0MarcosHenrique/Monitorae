import { createHash, randomBytes } from 'node:crypto'
import type { Redis } from 'ioredis'

/**
 * Sessões opacas armazenadas no Redis.
 *
 * - O identificador tem 256 bits (crypto.randomBytes) e só existe no cookie do navegador.
 * - O Redis guarda apenas o SHA-256 do identificador (uma cópia do Redis não permite usar sessões)
 *   e o mínimo de metadados: userId, criação e expiração.
 * - A expiração é ABSOLUTA: o TTL é definido na criação e nunca renovado.
 * - Qualquer falha de Redis lança SessionStoreUnavailableError (falha fechada: nunca autoriza).
 */

export const SESSION_KEY_PREFIX = 'monitorae:session:'

// 32 bytes em base64url = 43 caracteres. Rejeita lixo antes de tocar no Redis.
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/

export type SessionData = {
  userId: string
  createdAt: number
  expiresAt: number
}

export class SessionStoreUnavailableError extends Error {
  constructor() {
    super('Session store unavailable')
    this.name = 'SessionStoreUnavailableError'
  }
}

type SessionStoreOptions = {
  redis: Pick<Redis, 'set' | 'get' | 'del' | 'multi'>
  ttlSeconds: number
  /** Relógio injetável (ms), apenas para testes. */
  now?: () => number
}

export const hashSessionId = (sessionId: string) => createHash('sha256').update(sessionId).digest('hex')

export const isWellFormedSessionId = (value: unknown): value is string => {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value)
}

export const createSessionStore = ({ redis, ttlSeconds, now = Date.now }: SessionStoreOptions) => {
  const keyFor = (sessionId: string) => `${SESSION_KEY_PREFIX}${hashSessionId(sessionId)}`

  const create = async (userId: string) => {
    const sessionId = randomBytes(32).toString('base64url')
    const createdAt = now()
    const data: SessionData = { userId, createdAt, expiresAt: createdAt + ttlSeconds * 1000 }

    try {
      await redis.set(keyFor(sessionId), JSON.stringify(data), 'EX', ttlSeconds)
    } catch {
      throw new SessionStoreUnavailableError()
    }

    return { sessionId, expiresAt: data.expiresAt }
  }

  /**
   * Abre uma sessão nova e descarta, NA MESMA transação Redis (MULTI/EXEC), a sessão anterior deste navegador.
   *
   * - Atômico: ou a nova existe e a anterior some, ou nada muda (inclusive se um comando for recusado).
   * - Só a sessão anterior DESTE navegador é removida; sessões de outros dispositivos ficam intactas.
   * - Qualquer falha lança SessionStoreUnavailableError: o chamador NÃO deve emitir cookie.
   * - Caso ambíguo (a conexão cai depois do EXEC, antes da resposta): a sessão nova pode existir sem que
   *   o navegador receba o id. Ela é inalcançável (ninguém conhece o id) e expira no TTL; a anterior pode
   *   já ter sido removida (o usuário faz login de novo). Nunca sobra uma sessão válida desconhecida do usuário.
   */
  const replace = async (userId: string, previousSessionId: unknown) => {
    const sessionId = randomBytes(32).toString('base64url')
    const createdAt = now()
    const data: SessionData = { userId, createdAt, expiresAt: createdAt + ttlSeconds * 1000 }
    const payload = JSON.stringify(data)

    try {
      if (isWellFormedSessionId(previousSessionId)) {
        const results = await redis
          .multi()
          .set(keyFor(sessionId), payload, 'EX', ttlSeconds)
          .del(keyFor(previousSessionId))
          .exec()

        if (!results || results.length !== 2 || results.some(([error]) => error)) {
          throw new Error('transaction failed')
        }
      } else {
        await redis.set(keyFor(sessionId), payload, 'EX', ttlSeconds)
      }
    } catch {
      throw new SessionStoreUnavailableError()
    }

    return { sessionId, expiresAt: data.expiresAt }
  }

  // Devolve null para sessão inexistente, expirada, revogada ou corrompida.
  const get = async (sessionId: unknown): Promise<SessionData | null> => {
    if (!isWellFormedSessionId(sessionId)) {
      return null
    }

    let raw: string | null

    try {
      raw = await redis.get(keyFor(sessionId))
    } catch {
      throw new SessionStoreUnavailableError()
    }

    if (!raw) {
      return null
    }

    try {
      const data = JSON.parse(raw) as Partial<SessionData>

      if (
        typeof data.userId !== 'string' ||
        !data.userId ||
        typeof data.createdAt !== 'number' ||
        typeof data.expiresAt !== 'number' ||
        data.expiresAt <= now()
      ) {
        return null
      }

      return { userId: data.userId, createdAt: data.createdAt, expiresAt: data.expiresAt }
    } catch {
      return null
    }
  }

  const revoke = async (sessionId: unknown): Promise<void> => {
    if (!isWellFormedSessionId(sessionId)) {
      return
    }

    try {
      await redis.del(keyFor(sessionId))
    } catch {
      throw new SessionStoreUnavailableError()
    }
  }

  return { create, replace, get, revoke }
}

export type SessionStore = ReturnType<typeof createSessionStore>
