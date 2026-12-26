import Fastify from 'fastify'
import { config } from './config'
import { createRedisClient } from './lib/redis'
import { prisma } from './lib/prisma'
import { loggerRedactOptions } from './lib/safeLog'
import { createRequireAuth } from './middleware/requireAuth'
import { registerCors } from './plugins/cors'
import { registerSecurity } from './plugins/security'
import { authRoutes } from './routes/auth'
import { endpointRoutes } from './routes/endpoints'
import { createManualCheckLimiter } from './services/manualCheckLimiter'
import { createSessionStore, withSessionScripts } from './services/session'

type BuildAppOptions = {
  logger?: boolean
}

/**
 * Monta a aplicação HTTP sem iniciar workers, scheduler nem porta.
 * Usada por server.ts e pelos testes de integração.
 */
export const buildApp = async ({ logger = true }: BuildAppOptions = {}) => {
  const server = Fastify({
    logger: logger ? { redact: loggerRedactOptions } : false,
  })

  // Cliente Redis dedicado às sessões: sem fila offline e com timeouts curtos (falha fechada).
  const sessionRedis = createRedisClient('sessions', {
    enableOfflineQueue: false,
    // Não reenvia sozinho, na reconexão, comandos que não receberam resposta: o resultado fica indeterminado e é
    // resolvido pela verificação de estado do store (nunca por um reenvio tardio e invisível).
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
  })
  const sessions = createSessionStore({
    redis: withSessionScripts(sessionRedis),
    ttlSeconds: config.session.ttlSeconds,
    onWarning: (event, details) => server.log.error({ event, ...details }, 'Session store warning'),
  })
  const authDeps = { sessions, prisma, session: config.session, contextSecret: config.auth.secret }
  // Rotas privadas exigem X-Auth-Context (428/409). /api/auth/me é a exceção: é como o cliente descobre o contexto.
  const requireAuth = createRequireAuth(authDeps)
  const requireAuthNoContext = createRequireAuth({ ...authDeps, requireContext: false })

  // Limite de checks manuais: cliente próprio, sem fila offline e com timeouts curtos (falha fechada).
  const limiterRedis = createRedisClient('rate-limit', { enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 2000 })
  const manualCheckLimiter = createManualCheckLimiter(limiterRedis)

  server.decorateRequest('userId', '')
  server.addHook('onClose', async () => {
    sessionRedis.disconnect()
    limiterRedis.disconnect()
  })

  await registerCors(server, config.corsOrigins)
  await registerSecurity(server, config)

  server.get('/health', async () => ({
    status: 'ok',
    service: 'monitorae-backend',
    timestamp: new Date().toISOString(),
  }))

  await server.register(authRoutes, { prefix: '/api/auth', sessions, requireAuth: requireAuthNoContext, prisma })
  await server.register(endpointRoutes, { prefix: '/api/endpoints', requireAuth, manualCheckLimiter })

  return server
}
