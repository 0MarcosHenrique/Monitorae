import { PrismaClient } from '@prisma/client'
import { FastifyReply, FastifyRequest } from 'fastify'
import { SessionConfig } from '../config/env'
import { checkAuthContext, readSessionCookie } from '../lib/sessionCookie'
import { sendError } from '../lib/response'
import { SessionStore, SessionStoreUnavailableError } from '../services/session'

declare module 'fastify' {
  interface FastifyRequest {
    userId: string
  }
}

type RequireAuthDeps = {
  sessions: SessionStore
  prisma: Pick<PrismaClient, 'user'>
  session: SessionConfig
  /** AUTH_TOKEN_SECRET: usado só para derivar/comparar o contexto de autenticação. */
  contextSecret: string
  /**
   * true (padrão): rotas privadas exigem `X-Auth-Context` (ausente = 428, divergente = 409), avaliado
   * DEPOIS de sessão válida (sessão ausente/inválida = 401). false: apenas /api/auth/me, que é como o cliente
   * descobre o contexto.
   */
  requireContext?: boolean
}

/**
 * Ponto único de validação de sessão: cookie -> sessão no Redis (não expirada)
 * -> usuário ainda existe -> contexto (428/409) -> request.userId. Falha fechada: Redis fora = 503, nunca acesso.
 * O contexto nunca substitui cookie, CSRF nem posse dos dados.
 *
 * Respostas PASSIVAS (esta é uma) NUNCA emitem Set-Cookie: o navegador aplica o Set-Cookie de qualquer resposta que
 * chegue, mesmo atrasada, e uma 401 antiga apagaria o cookie de uma sessão mais nova (SKY-02). Um cookie inválido
 * permanece no navegador até expirar ou ser substituído por um login/registro; só /logout (explícito) o limpa.
 */
export const createRequireAuth = ({ sessions, prisma, session, contextSecret, requireContext = true }: RequireAuthDeps) => {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const sessionId = readSessionCookie(request, session)

    if (!sessionId) {
      return sendError(reply, 'Unauthorized', 401)
    }

    try {
      const data = await sessions.get(sessionId)

      if (!data) {
        return sendError(reply, 'Unauthorized', 401)
      }

      const user = await prisma.user.findUnique({ where: { id: data.userId }, select: { id: true } })

      if (!user) {
        await sessions.revoke(sessionId)
        return sendError(reply, 'Unauthorized', 401)
      }

      if (requireContext) {
        const context = checkAuthContext(request, contextSecret, sessionId)

        if (context === 'missing') {
          return sendError(reply, 'Session context required', 428)
        }

        if (context === 'mismatch') {
          return sendError(reply, 'Session context changed', 409)
        }
      }

      request.userId = user.id
    } catch (error) {
      if (error instanceof SessionStoreUnavailableError) {
        return sendError(reply, 'Service unavailable', 503)
      }

      throw error
    }
  }
}

export type RequireAuth = ReturnType<typeof createRequireAuth>
