import { PrismaClient } from '@prisma/client'
import { FastifyInstance, FastifyReply } from 'fastify'
import { config } from '../config'
import { describeError } from '../lib/safeLog'
import { sendError, sendSuccess } from '../lib/response'
import {
  buildCookieOptions,
  clearSessionCookie,
  csrfUserInfo,
  readSessionCookie,
  setSessionCookie,
} from '../lib/sessionCookie'
import { RequireAuth } from '../middleware/requireAuth'
import { hashPassword, verifyPassword } from '../services/auth'
import { SessionStore, SessionStoreUnavailableError } from '../services/session'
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
  const handleFailure = (reply: FastifyReply, err: unknown) => {
    if (err instanceof SessionStoreUnavailableError) {
      return sendError(reply, 'Service unavailable', 503)
    }

    fastify.log.error(describeError(err), 'Request failed')
    return sendError(reply, 'Internal Server Error', 500)
  }

  // Abre uma sessão nova (id novo a cada login/registro) e descarta a anterior deste navegador.
  const startSession = async (request: Parameters<typeof readSessionCookie>[0], reply: FastifyReply, userId: string) => {
    const previous = readSessionCookie(request, config.session)
    const { sessionId } = await sessions.create(userId)

    if (previous) {
      await sessions.revoke(previous).catch(() => undefined)
    }

    setSessionCookie(reply, config.session, sessionId)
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

      await startSession(request, reply, user.id)

      return sendSuccess(reply, { user }, 201)
    } catch (err) {
      return handleFailure(reply, err)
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

      await startSession(request, reply, user.id)

      return sendSuccess(reply, {
        user: { id: user.id, email: user.email, name: user.name, slug: user.slug },
      })
    } catch (err) {
      return handleFailure(reply, err)
    }
  })

  // Idempotente: sem sessão válida também responde sucesso e limpa o cookie.
  fastify.post('/logout', async (request, reply) => {
    try {
      const sessionId = readSessionCookie(request, config.session)

      if (sessionId) {
        await sessions.revoke(sessionId)
      }

      clearSessionCookie(reply, config.session)

      return sendSuccess(reply, { loggedOut: true })
    } catch (err) {
      return handleFailure(reply, err)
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

      return sendSuccess(reply, { user })
    } catch (err) {
      return handleFailure(reply, err)
    }
  })
}
