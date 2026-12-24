import { PrismaClient } from '@prisma/client'
import { FastifyReply, FastifyRequest } from 'fastify'
import { SessionConfig } from '../config/env'
import { clearSessionCookie, readSessionCookie } from '../lib/sessionCookie'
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
}

/**
 * Ponto único de validação de sessão: cookie -> sessão no Redis (não expirada)
 * -> usuário ainda existe -> request.userId. Falha fechada: Redis fora = 503, nunca acesso.
 */
export const createRequireAuth = ({ sessions, prisma, session }: RequireAuthDeps) => {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const sessionId = readSessionCookie(request, session)

    if (!sessionId) {
      return sendError(reply, 'Unauthorized', 401)
    }

    try {
      const data = await sessions.get(sessionId)

      if (!data) {
        clearSessionCookie(reply, session)
        return sendError(reply, 'Unauthorized', 401)
      }

      const user = await prisma.user.findUnique({ where: { id: data.userId }, select: { id: true } })

      if (!user) {
        await sessions.revoke(sessionId)
        clearSessionCookie(reply, session)
        return sendError(reply, 'Unauthorized', 401)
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
