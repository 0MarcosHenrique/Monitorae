import { prisma } from '../lib/prisma'
import { createRedisClient } from '../lib/redis'
import { runHealthCheck } from './checker'
import { createAlertIntents, deliverAlertIntents, type AlertIntent } from './alertNotifier'
import { logSafeError } from '../lib/safeLog'
import { describeMonitor, sanitizeAlertText } from './alertMessages'

const publisher = createRedisClient('publisher')

/** Encerra a conexão de pub/sub (usado no desligamento e nos testes de integração). */
export const closeStatusPublisher = () => publisher.disconnect()

type HealthCheckEndpoint = {
  id: string
  url: string
  method: string
  headers?: unknown
  body?: unknown
  expectedStatus: number[]
  timeout: number
  expectedBodyContains?: string | null
}

const publishStatusChange = async (endpointId: string, status: string) => {
  await publisher.publish('endpoint-status-changed', JSON.stringify({
    endpointId,
    status,
  }))
}

/** O check foi cancelado porque o lease do slot se perdeu: o resultado não é confiável e não deve virar DOWN nem alerta. */
export class CheckDiscardedError extends Error {}

type TransitionOutcome = { previousStatus: string | null; intents: AlertIntent[]; name: string } | null

/**
 * Um check, em três passos independentes (01C.7):
 *  1. o `HealthCheck` é gravado sozinho: um resultado válido nunca é desfeito por falha de incidente, alerta ou entrega;
 *  2. UMA transação (com lock da linha do monitor) grava o novo status, o incidente e a intenção de alerta: ou tudo, ou
 *     nada. Se falhar, o status NÃO muda e a transição é detectada de novo no retry/próximo check. O lock serializa
 *     checks concorrentes do mesmo monitor: só um deles enxerga a transição (sem incidente nem alerta duplicados);
 *  3. depois do commit, a entrega externa (Discord/Telegram/SMTP), que pode falhar sem afetar nada acima.
 */
export const processEndpointHealthCheck = async (endpoint: HealthCheckEndpoint, signal?: AbortSignal) => {
  const result = await runHealthCheck({
    url: endpoint.url,
    method: endpoint.method,
    headers: endpoint.headers ? JSON.parse(JSON.stringify(endpoint.headers)) : undefined,
    body: endpoint.body ? JSON.parse(JSON.stringify(endpoint.body)) : undefined,
    timeout: endpoint.timeout,
    expectedStatus: endpoint.expectedStatus,
    expectedBodyContains: endpoint.expectedBodyContains || undefined,
  }, signal)

  if (signal?.aborted) {
    throw new CheckDiscardedError()
  }

  const existing = await prisma.endpoint.findUnique({
    where: { id: endpoint.id },
    select: { isActive: true },
  })

  if (!existing || !existing.isActive) {
    return null
  }

  const newStatus = result.isUp ? 'UP' : 'DOWN'
  const healthCheck = await prisma.healthCheck.create({
    data: {
      endpointId: endpoint.id,
      statusCode: result.statusCode,
      latency: result.latency,
      isUp: result.isUp,
      responseBody: result.responseBody,
      errorMessage: result.errorMessage,
    },
  })

  const transition: TransitionOutcome = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ currentStatus: string | null; isActive: boolean; name: string }[]>`SELECT "currentStatus", "isActive", "name" FROM "Endpoint" WHERE "id" = ${endpoint.id} FOR UPDATE`
    const row = rows[0]

    if (!row || !row.isActive) {
      return null
    }

    const previousStatus = row.currentStatus
    const changed = previousStatus !== null && previousStatus !== newStatus
    let intents: AlertIntent[] = []

    await tx.endpoint.update({ where: { id: endpoint.id }, data: { currentStatus: newStatus, lastCheckedAt: new Date() } })

    if (changed && newStatus === 'DOWN') {
      // No máximo um incidente aberto por monitor, mesmo que um retry reprocesse a transição.
      const open = await tx.incident.findFirst({ where: { endpointId: endpoint.id, resolvedAt: null } })

      if (!open) {
        await tx.incident.create({ data: { endpointId: endpoint.id, startedAt: new Date(), errorCode: result.statusCode, errorMessage: result.errorMessage } })
      }

      intents = await createAlertIntents(tx, {
        endpointId: endpoint.id,
        type: 'DOWN',
        message: sanitizeAlertText(`Endpoint ${describeMonitor(row.name, endpoint.url)} is DOWN. Error: ${result.errorMessage || result.statusCode}`),
      })
    }

    if (changed && newStatus === 'UP') {
      intents = await createAlertIntents(tx, {
        endpointId: endpoint.id,
        type: 'UP_AGAIN',
        message: sanitizeAlertText(`Endpoint ${describeMonitor(row.name, endpoint.url)} recovered.`),
      })

      const resolvedAt = new Date()

      for (const incident of await tx.incident.findMany({ where: { endpointId: endpoint.id, resolvedAt: null } })) {
        await tx.incident.update({ where: { id: incident.id }, data: { resolvedAt, duration: Math.floor((resolvedAt.getTime() - incident.startedAt.getTime()) / 1000) } })
      }
    }

    return { previousStatus, intents, name: row.name }
  })

  if (!transition) {
    return null
  }

  if (transition.previousStatus !== null && transition.previousStatus !== newStatus) {
    // O aviso em tempo real é melhor esforço: Redis fora do ar não pode falhar um check já consistente no banco.
    await publishStatusChange(endpoint.id, newStatus).catch((error) => logSafeError('STATUS', error, { stage: 'publish' }))
  }

  await deliverAlertIntents(transition.intents, signal)

  return {
    healthCheck,
    result,
    previousStatus: transition.previousStatus,
    currentStatus: newStatus,
  }
}
