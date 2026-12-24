import cookie from '@fastify/cookie'
import csrfProtection from '@fastify/csrf-protection'
import { FastifyInstance } from 'fastify'
import { AppConfig } from '../config/env'
import { describeError } from '../lib/safeLog'
import { sendError } from '../lib/response'
import { timingSafeEqual } from 'node:crypto'
import { buildCookieOptions, csrfUserInfo, deriveContextId, deriveKey, readSessionCookie } from '../lib/sessionCookie'

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * Cookies assinados, proteção CSRF vinculada à sessão, validação estrita de Origin,
 * `Cache-Control: no-store` na API e tratamento de erros no envelope padrão.
 *
 * Deve ser registrado ANTES das rotas e depois do CORS.
 */
export const registerSecurity = async (server: FastifyInstance, config: Pick<AppConfig, 'auth' | 'session' | 'corsOrigins'>) => {
  const allowedOrigins = new Set(config.corsOrigins)

  await server.register(cookie, { secret: deriveKey(config.auth.secret, 'cookie-signing') })

  await server.register(csrfProtection, {
    cookieKey: config.session.csrfCookieName,
    cookieOpts: { ...buildCookieOptions(config.session), signed: true },
    // Token só aceito no header; nunca no corpo nem na query.
    getToken: (request) => {
      const header = request.headers['x-csrf-token']
      return typeof header === 'string' ? header : undefined
    },
    getUserInfo: (request) => csrfUserInfo(request, config.session),
    csrfOpts: { hmacKey: deriveKey(config.auth.secret, 'csrf-hmac') },
    logLevel: 'debug',
  })

  // Origin: se o navegador enviou, precisa estar na lista (vale também para a emissão do token CSRF).
  // Sem Origin (clientes não-navegador) a requisição segue, mas ainda exige o token CSRF.
  server.addHook('onRequest', (request, reply, done) => {
    if (!request.url.startsWith('/api/')) {
      return done()
    }

    const origin = request.headers.origin
    const isCsrfIssue = request.method === 'GET' && request.url.split('?')[0] === '/api/auth/csrf'
    const needsOriginCheck = UNSAFE_METHODS.has(request.method) || isCsrfIssue

    if (needsOriginCheck && origin !== undefined && !allowedOrigins.has(origin)) {
      sendError(reply, 'Forbidden', 403)
      return
    }

    // Precondição de contexto (opcional, mas validada quando enviada): a requisição foi iniciada sob uma sessão
    // diferente da atual (troca de conta, logout ou login em outra aba). Roda antes de qualquer handler e do retry.
    // NÃO substitui autenticação nem autorização: o cookie e a posse dos dados continuam sendo verificados.
    const declaredContext = request.headers['x-auth-context']

    if (declaredContext !== undefined) {
      const sessionId = readSessionCookie(request, config.session)
      const expected = sessionId ? Buffer.from(deriveContextId(config.auth.secret, sessionId)) : null
      const received = Buffer.from(typeof declaredContext === 'string' ? declaredContext : '')

      if (!expected || expected.length !== received.length || !timingSafeEqual(expected, received)) {
        sendError(reply, 'Session context changed', 409)
        return
      }
    }

    if (!UNSAFE_METHODS.has(request.method)) {
      return done()
    }

    // Falha de CSRF é respondida pelo error handler abaixo (403 no envelope padrão).
    server.csrfProtection(request, reply, done)
  })

  server.addHook('onSend', async (request, reply, payload) => {
    if (request.url.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store')
    }

    return payload
  })

  server.setErrorHandler((error, request, reply) => {
    const code = (error as { code?: string }).code
    const statusCode = (error as { statusCode?: number }).statusCode

    if (typeof code === 'string' && code.startsWith('FST_CSRF_')) {
      return sendError(reply, 'Invalid or missing CSRF token', 403)
    }

    if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500) {
      return sendError(reply, 'Bad Request', statusCode)
    }

    request.log.error(describeError(error), 'Request failed')
    return sendError(reply, 'Internal Server Error', 500)
  })
}
