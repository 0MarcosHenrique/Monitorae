import { PrismaClient } from '@prisma/client'
import { FastifyInstance, FastifyReply } from 'fastify'
import { config } from '../config'
import { describeError } from '../lib/safeLog'
import { sendError, sendSuccess } from '../lib/response'
import {
  buildCookieOptions,
  clearSessionCookie,
  csrfUserInfo,
  checkAuthContext,
  deriveContextId,
  readSessionCookie,
  setSessionCookie,
} from '../lib/sessionCookie'
import { RequireAuth } from '../middleware/requireAuth'
import { hashPassword, verifyPassword } from '../services/auth'
import { SessionReplacementConflictError, SessionStore, SessionStoreUnavailableError } from '../services/session'
import { loginSchema, registerSchema } from '../validators/auth'

type AuthRoutesOptions = {
  sessions: SessionStore
  requireAuth: RequireAuth
  prisma: PrismaClient
}

const publicUserSelect = { id: true, email: true, name: true, slug: true } as const

const createSlug = (email: string) => {
  const base = email.split('@')[0]
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')

  return `${base || 'user'}-${Date.now()}`
}

export const authRoutes = async (fastify: FastifyInstance, { sessions, requireAuth, prisma }: AuthRoutesOptions) => {
  // Falhas de sessão (Redis) viram 503 e são registradas sem dados sensíveis (só operação e tipo de erro).
  const handleFailure = (reply: FastifyReply, err: unknown, operation: string, context: Record<string, unknown> = {}) => {
    if (err instanceof SessionReplacementConflictError) {
      fastify.log.info({ operation, ...context }, 'Concurrent session replacement rejected')
      return sendError(reply, 'Session replacement conflict', 409)
    }

    if (err instanceof SessionStoreUnavailableError) {
      fastify.log.warn({ operation, reason: err.reason, ...context, ...describeError(err) }, 'Session operation failed')
      return sendError(reply, 'Service unavailable', 503)
    }

    fastify.log.error({ operation, ...describeError(err) }, 'Request failed')
    return sendError(reply, 'Internal Server Error', 500)
  }

  // Substitui a sessão anterior DESTE navegador pela nova (script Lua com compensação explícita). Só emite o cookie
  // depois da confirmação; se falhar, lança (503/409) sem cookie. Duas trocas concorrentes da mesma sessão
  // anterior: uma vence, a outra recebe 409.
  const startSession = async (request: Parameters<typeof readSessionCookie>[0], reply: FastifyReply, userId: string) => {
    const previous = readSessionCookie(request, config.session)
    const { sessionId } = await sessions.replace(userId, previous)

    setSessionCookie(reply, config.session, sessionId)

    return deriveContextId(config.auth.secret, sessionId)
  }

  // Emite o token CSRF (vinculado ao contexto de sessão atual). O segredo fica em cookie HttpOnly.
  fastify.get('/csrf', async (request, reply) => {
    const token = reply.generateCsrf({
      ...buildCookieOptions(config.session),
      signed: true,
      userInfo: csrfUserInfo(request, config.session),
    })

    return sendSuccess(reply, { csrfToken: token })
  })

  fastify.post('/register', async (request, reply) => {
    let userPersisted = false

    try {
      const result = registerSchema.safeParse(request.body)

      if (!result.success) {
        return sendError(reply, result.error.format(), 400)
      }

      const existingUser = await prisma.user.findUnique({
        where: { email: result.data.email },
      })

      if (existingUser) {
        return sendError(reply, 'Email already registered', 409)
      }

      const user = await prisma.user.create({
        data: {
          email: result.data.email,
          name: result.data.name,
          slug: createSlug(result.data.email),
          passwordHash: hashPassword(result.data.password),
        },
        select: publicUserSelect,
      })
      userPersisted = true

      // O usuário já está gravado no PostgreSQL. Se a sessão falhar (503), o cadastro NÃO é revertido:
      // o cliente recupera o acesso com POST /login (cadastrar de novo devolve 409, sem duplicar o registro).
      const contextId = await startSession(request, reply, user.id)

      return sendSuccess(reply, { user, contextId }, 201)
    } catch (err) {
      return handleFailure(reply, err, 'register', { userPersisted: userPersisted })
    }
  })

  fastify.post('/login', async (request, reply) => {
    try {
      const result = loginSchema.safeParse(request.body)

      if (!result.success) {
        return sendError(reply, result.error.format(), 400)
      }

      const user = await prisma.user.findUnique({
        where: { email: result.data.email },
      })

      if (!user?.passwordHash || !verifyPassword(result.data.password, user.passwordHash)) {
        return sendError(reply, 'Invalid email or password', 401)
      }

      const contextId = await startSession(request, reply, user.id)

      return sendSuccess(reply, {
        user: { id: user.id, email: user.email, name: user.name, slug: user.slug },
        contextId,
      })
    } catch (err) {
      return handleFailure(reply, err, 'login')
    }
  })

  // Idempotente: sem sessão válida também responde sucesso e limpa o cookie.
  fastify.post('/logout', async (request, reply) => {
    try {
      const sessionId = readSessionCookie(request, config.session)

      // Logout só encerra a sessão do cookie. Se o cliente declarou um contexto e ele não é o da sessão atual
      // (aba obsoleta após troca de conta), recusa com 409 para não encerrar a sessão de outra conta.
      if (sessionId) {
        if (checkAuthContext(request, config.auth.secret, sessionId) === 'mismatch') {
          return sendError(reply, 'Session context changed', 409)
        }

        await sessions.revoke(sessionId)
      }

      clearSessionCookie(reply, config.session)

      return sendSuccess(reply, { loggedOut: true })
    } catch (err) {
      return handleFailure(reply, err, 'logout')
    }
  })

  fastify.get('/me', { preHandler: requireAuth }, async (request, reply) => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: request.userId },
        select: publicUserSelect,
      })

      if (!user) {
        return sendError(reply, 'Unauthorized', 401)
      }

      const sessionId = readSessionCookie(request, config.session)

      return sendSuccess(reply, { user, contextId: sessionId ? deriveContextId(config.auth.secret, sessionId) : null })
    } catch (err) {
      return handleFailure(reply, err, 'me')
    }
  })
}
