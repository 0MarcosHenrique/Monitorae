import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'crypto'
import { readAuthConfig } from '../config/env'

export type TokenPayload = {
  userId: string
  exp: number
}

const MAX_TOKEN_LENGTH = 1024
const MAX_USER_ID_LENGTH = 128
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/

const toBase64Url = (input: string | Buffer) => {
  return Buffer.from(input).toString('base64url')
}

type TokenServiceOptions = {
  secret: string
  ttlSeconds: number
  /** Relógio injetável (ms), apenas para testes. */
  now?: () => number
}

/**
 * Serviço de tokens Bearer assinados com HMAC-SHA256.
 * Formato inalterado: base64url(payload).base64url(assinatura).
 */
export const createTokenService = ({ secret, ttlSeconds, now = Date.now }: TokenServiceOptions) => {
  const signBuffer = (value: string) => createHmac('sha256', secret).update(value).digest()

  const createToken = (userId: string) => {
    const payload: TokenPayload = {
      userId,
      exp: Math.floor(now() / 1000) + ttlSeconds,
    }
    const encodedPayload = toBase64Url(JSON.stringify(payload))

    return `${encodedPayload}.${signBuffer(encodedPayload).toString('base64url')}`
  }

  // Qualquer falha devolve null: nunca lança nem diferencia o motivo ao chamador.
  const verifyToken = (token: unknown): TokenPayload | null => {
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      return null
    }

    const parts = token.split('.')

    if (parts.length !== 2) {
      return null
    }

    const [encodedPayload, encodedSignature] = parts

    if (!BASE64URL_PATTERN.test(encodedPayload) || !BASE64URL_PATTERN.test(encodedSignature)) {
      return null
    }

    const received = Buffer.from(encodedSignature, 'base64url')
    const expected = signBuffer(encodedPayload)

    // timingSafeEqual lança se os tamanhos diferem, por isso a checagem prévia.
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
      return null
    }

    // Rejeita codificações não canônicas da mesma assinatura.
    if (received.toString('base64url') !== encodedSignature) {
      return null
    }

    try {
      const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as Partial<TokenPayload>

      if (
        !payload ||
        typeof payload !== 'object' ||
        typeof payload.userId !== 'string' ||
        payload.userId.length === 0 ||
        payload.userId.length > MAX_USER_ID_LENGTH ||
        typeof payload.exp !== 'number' ||
        !Number.isInteger(payload.exp) ||
        payload.exp <= Math.floor(now() / 1000)
      ) {
        return null
      }

      return { userId: payload.userId, exp: payload.exp }
    } catch {
      return null
    }
  }

  return { createToken, verifyToken }
}

// Serviço padrão, criado sob demanda a partir do ambiente. Em produção a
// configuração já foi validada na inicialização (config/index.ts); se mesmo
// assim estiver inválida, ConfigError é lançado, sem fallback inseguro.
let defaultService: ReturnType<typeof createTokenService> | null = null

const getDefaultService = () => {
  if (!defaultService) {
    const { secret, ttlSeconds } = readAuthConfig(process.env)
    defaultService = createTokenService({ secret, ttlSeconds })
  }

  return defaultService
}

export const createAuthToken = (userId: string) => getDefaultService().createToken(userId)

export const verifyAuthToken = (token: string): TokenPayload | null => getDefaultService().verifyToken(token)

export const hashPassword = (password: string) => {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')

  return `${salt}:${hash}`
}

export const verifyPassword = (password: string, storedHash: string) => {
  const [salt, hash] = storedHash.split(':')

  if (!salt || !hash) {
    return false
  }

  const derived = scryptSync(password, salt, 64)
  const stored = Buffer.from(hash, 'hex')

  if (derived.length !== stored.length) {
    return false
  }

  return timingSafeEqual(derived, stored)
}
