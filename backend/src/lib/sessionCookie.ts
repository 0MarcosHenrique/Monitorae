import { createHash, createHmac } from 'node:crypto'
import { FastifyReply, FastifyRequest } from 'fastify'
import { SessionConfig } from '../config/env'
import { isWellFormedSessionId } from '../services/session'

/** Chave derivada por finalidade: o mesmo AUTH_TOKEN_SECRET nunca é usado cru em dois contextos. */
export const deriveKey = (secret: string, purpose: string) => {
  return createHmac('sha256', secret).update(`monitorae:${purpose}`).digest('hex')
}

export const buildCookieOptions = (session: SessionConfig) => ({
  httpOnly: true,
  secure: session.secureCookies,
  sameSite: 'strict' as const,
  path: '/',
})

/** Lê o cookie de sessão; valores malformados são tratados como ausentes. */
export const readSessionCookie = (request: FastifyRequest, session: SessionConfig): string | null => {
  const value = request.cookies?.[session.cookieName]

  return isWellFormedSessionId(value) ? value : null
}

export const setSessionCookie = (reply: FastifyReply, session: SessionConfig, sessionId: string) => {
  reply.setCookie(session.cookieName, sessionId, {
    ...buildCookieOptions(session),
    maxAge: session.ttlSeconds,
  })
}

/** Remove o cookie com os mesmos atributos usados na criação (Path, Secure, SameSite). */
export const clearSessionCookie = (reply: FastifyReply, session: SessionConfig) => {
  reply.clearCookie(session.cookieName, buildCookieOptions(session))
}

/**
 * Contexto ao qual o token CSRF fica vinculado: hash do cookie de sessão atual
 * (ou 'anonymous' sem sessão). Um token obtido antes do login não vale depois dele.
 */
export const csrfUserInfo = (request: FastifyRequest, session: SessionConfig) => {
  const sessionId = readSessionCookie(request, session)

  return sessionId ? createHash('sha256').update(sessionId).digest('hex') : 'anonymous'
}

/**
 * Identificador de CONTEXTO de sessão exposto ao JavaScript: HMAC (chave do servidor) do id da sessão.
 * Não revela o id, não autentica ninguém (o cookie continua sendo necessário) e muda a cada nova sessão.
 * O cliente o devolve em `X-Auth-Context` para que o servidor recuse requisições iniciadas sob outra sessão.
 */
export const deriveContextId = (secret: string, sessionId: string) => {
  return createHmac('sha256', deriveKey(secret, 'auth-context')).update(sessionId).digest('base64url')
}
