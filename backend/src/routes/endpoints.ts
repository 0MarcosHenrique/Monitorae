import { cancelUnstartedForEndpoint } from '../services/alertDeliveryStore'
import { DELIVERY_PUBLIC_SELECT, toPublicAlert } from '../services/alertDeliveryView'
import { FastifyInstance, FastifyReply } from 'fastify'
import { prisma } from '../lib/prisma'
import { describeError } from '../lib/safeLog'
import { RequireAuth } from '../middleware/requireAuth'
import { LIMITS } from '../security/limits'
import type { ManualCheckLimiter } from '../services/manualCheckLimiter'
import { processEndpointHealthCheck } from '../services/healthCheckRunner'
import { addEndpointJob, removeEndpointJob } from '../workers/scheduler'
import {
  createEndpointSchema,
  endpointIdParamsSchema,
  updateEndpointSchema,
} from '../validators/endpoint'

const sendSuccess = (reply: FastifyReply, data: unknown, statusCode = 200, meta?: { scheduling: 'pending' }) => {
  return reply.status(statusCode).send({
    success: true,
    data,
    error: null,
    ...(meta ? { meta } : {}),
  })
}

/**
 * O monitor já está salvo no banco quando o agendamento é feito (Postgres e Redis não têm transação em comum). Se o
 * Redis falhar aqui, a alteração PERMANECE e a resposta diz a verdade: sucesso, com `meta.scheduling = "pending"`. A
 * reconciliação periódica (e a do boot) aplica o agendamento depois, de forma idempotente; nada é duplicado nem apagado.
 */
const scheduleSafely = async (operation: () => Promise<unknown>, log: (error: unknown) => void) => {
  try {
    await operation()

    return true
  } catch (error) {
    log(error)

    return false
  }
}

const sendError = (reply: FastifyReply, error: unknown, statusCode: number) => {
  return reply.status(statusCode).send({
    success: false,
    data: null,
    error,
  })
}

class QuotaExceededError extends Error {}

export const endpointRoutes = async (fastify: FastifyInstance, { requireAuth, manualCheckLimiter }: { requireAuth: RequireAuth; manualCheckLimiter: ManualCheckLimiter }) => {
  let manualChecksInFlight = 0

  // Toda rota de endpoints exige sessão válida; request.userId vem da sessão, nunca do cliente.
  fastify.addHook('preHandler', requireAuth)

  fastify.get('/', async (request, reply) => {
    try {
      const endpoints = await prisma.endpoint.findMany({
        where: {
          userId: request.userId,
          isActive: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
        include: {
          healthChecks: {
            orderBy: {
              checkedAt: 'desc',
            },
            take: 1,
          },
        },
      })

      return sendSuccess(reply, endpoints)
    } catch (err) {
      fastify.log.error(describeError(err), 'Request failed')
      return sendError(reply, 'Internal Server Error', 500)
    }
  })

  fastify.get('/:id', async (request, reply) => {
    try {
      const result = endpointIdParamsSchema.safeParse(request.params)

      if (!result.success) {
        return sendError(reply, 'Invalid ID format', 400)
      }

      const endpoint = await prisma.endpoint.findFirst({
        where: { id: result.data.id, userId: request.userId, isActive: true },
        include: {
          healthChecks: {
            orderBy: {
              checkedAt: 'desc',
            },
            take: 30,
          },
          alerts: {
            orderBy: {
              createdAt: 'desc',
            },
            take: 20,
            // Estado da entrega durável (no máximo uma por alerta: unique [alertId, channel]); lista branca de campos, sem N+1.
            include: { deliveries: { select: DELIVERY_PUBLIC_SELECT, take: 1 } },
          },
          incidents: {
            orderBy: {
              startedAt: 'desc',
            },
            take: 10,
          },
        },
      })

      if (!endpoint) {
        return sendError(reply, 'Endpoint not found', 404)
      }

      return sendSuccess(reply, { ...endpoint, alerts: endpoint.alerts.map(toPublicAlert) })
    } catch (err) {
      fastify.log.error(describeError(err), 'Request failed')
      return sendError(reply, 'Internal Server Error', 500)
    }
  })

  fastify.post('/:id/check', async (request, reply) => {
    try {
      const result = endpointIdParamsSchema.safeParse(request.params)

      if (!result.success) {
        return sendError(reply, 'Invalid ID format', 400)
      }

      // Capacidade reservada ANTES de qualquer await (JS é single-thread: a checagem e o incremento são atômicos) e
      // devolvida uma única vez no finally. Sem isso, várias requisições passavam pela checagem antes de alguma incrementar.
      if (manualChecksInFlight >= LIMITS.manualChecksInFlight) {
        reply.header('Retry-After', '5')

        return sendError(reply, 'The server is busy running checks. Try again shortly.', 429)
      }

      manualChecksInFlight += 1

      let reserved = true
      const releaseReservation = () => {
        if (reserved) {
          reserved = false
          manualChecksInFlight -= 1
        }
      }

      try {
        const decision = await manualCheckLimiter(request.userId)

        if (!decision.allowed) {
          if (decision.reason === 'unavailable') {
            return sendError(reply, 'Service temporarily unavailable', 503)
          }

          reply.header('Retry-After', String(decision.retryAfterSeconds))

          return sendError(reply, `Too many manual checks. Try again in ${decision.retryAfterSeconds} seconds.`, 429)
        }

        const endpoint = await prisma.endpoint.findFirst({
          where: { id: result.data.id, userId: request.userId, isActive: true },
        })

        if (!endpoint) {
          return sendError(reply, 'Endpoint not found', 404)
        }

        const processed = await processEndpointHealthCheck(endpoint)

        if (!processed) {
          return sendError(reply, 'Endpoint not found', 404)
        }

        return sendSuccess(reply, processed, 201)
      } finally {
        releaseReservation()
      }
    } catch (err) {
      fastify.log.error(describeError(err), 'Request failed')
      return sendError(reply, 'Internal Server Error', 500)
    }
  })

  fastify.post('/', async (request, reply) => {
    try {
      const result = createEndpointSchema.safeParse(request.body)

      if (!result.success) {
        return sendError(reply, result.error.format(), 400)
      }

      // Cota por usuário resistente a criações concorrentes: o lock consultivo transacional serializa as criações do
      // MESMO usuário (outros usuários não esperam), então contar e criar não têm janela de corrida.
      const endpoint = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${request.userId}, 0))`

        const active = await tx.endpoint.count({ where: { userId: request.userId, isActive: true } })

        if (active >= LIMITS.maxActiveMonitorsPerUser) {
          throw new QuotaExceededError()
        }

        return tx.endpoint.create({
          data: {
            ...result.data,
            userId: request.userId,
          },
        })
      })

      const scheduled = await scheduleSafely(() => addEndpointJob(endpoint), (error) => fastify.log.error(describeError(error), 'Scheduling failed after create; reconciliation will retry'))

      return sendSuccess(reply, endpoint, 201, scheduled ? undefined : { scheduling: 'pending' })
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return sendError(reply, `Monitor limit reached (${LIMITS.maxActiveMonitorsPerUser} active monitors per account).`, 403)
      }

      fastify.log.error(describeError(err), 'Request failed')
      return sendError(reply, 'Internal Server Error', 500)
    }
  })

  fastify.put('/:id', async (request, reply) => {
    try {
      const paramsResult = endpointIdParamsSchema.safeParse(request.params)
      if (!paramsResult.success) {
        return sendError(reply, 'Invalid ID format', 400)
      }

      const bodyResult = updateEndpointSchema.safeParse(request.body)
      if (!bodyResult.success) {
        return sendError(reply, bodyResult.error.format(), 400)
      }

      const { id } = paramsResult.data

      // A posse é verificada na própria operação de escrita (atômico, sem janela entre checar e gravar).
      const updated = await prisma.endpoint.updateMany({
        where: { id, userId: request.userId, isActive: true },
        data: bodyResult.data,
      })

      if (updated.count === 0) {
        return sendError(reply, 'Endpoint not found', 404)
      }

      const updatedEndpoint = await prisma.endpoint.findFirst({
        where: { id, userId: request.userId, isActive: true },
      })

      if (!updatedEndpoint) {
        return sendError(reply, 'Endpoint not found', 404)
      }

      const scheduled = await scheduleSafely(() => addEndpointJob(updatedEndpoint), (error) => fastify.log.error(describeError(error), 'Rescheduling failed after update; reconciliation will retry'))

      return sendSuccess(reply, updatedEndpoint, 200, scheduled ? undefined : { scheduling: 'pending' })
    } catch (err) {
      fastify.log.error(describeError(err), 'Request failed')
      return sendError(reply, 'Internal Server Error', 500)
    }
  })

  fastify.delete('/:id', async (request, reply) => {
    try {
      const result = endpointIdParamsSchema.safeParse(request.params)

      if (!result.success) {
        return sendError(reply, 'Invalid ID format', 400)
      }

      const { id } = result.data

      // A exclusão lógica e o cancelamento das entregas AINDA NÃO INICIADAS são atômicos. Entregas já iniciadas continuam
      // (a chamada externa não se desfaz) e SENT permanece SENT. Sem AlertDelivery (modo inline) não há nada a cancelar.
      const deleted = await prisma.$transaction(async (tx) => {
        const updated = await tx.endpoint.updateMany({
          where: { id, userId: request.userId, isActive: true },
          data: { isActive: false },
        })

        if (updated.count > 0) await cancelUnstartedForEndpoint(tx, { endpointId: id })

        return updated
      })

      if (deleted.count === 0) {
        return sendError(reply, 'Endpoint not found', 404)
      }

      await scheduleSafely(() => removeEndpointJob(id), (error) => fastify.log.error(describeError(error), 'Removing the schedule failed after delete; reconciliation will retry'))

      return sendSuccess(reply, { id, deleted: true })
    } catch (err) {
      fastify.log.error(describeError(err), 'Request failed')
      return sendError(reply, 'Internal Server Error', 500)
    }
  })
}
