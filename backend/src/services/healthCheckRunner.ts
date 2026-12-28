import { prisma } from '../lib/prisma'
import { createRedisClient } from '../lib/redis'
import { runHealthCheck } from './checker'
import { createAlertIntents, deliverAlertIntents, type AlertInput, type AlertIntent } from './alertNotifier'
import { readAlertDeliveryMode } from './alertDeliveryConfig'
import { signalDeliveries } from './alertDeliverySignal'
import { createAlertWithDeliveries } from './alertDeliveryStore'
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

type TransitionOutcome =
  | { stale: false; previousStatus: string | null; intents: AlertIntent[]; durable: boolean; name: string }
  | { stale: true; currentStatus: string | null }
  | null

/**
 * Instante da OBSERVAÇÃO (01C.11): o relógio do PostgreSQL (`clock_timestamp()`), lido imediatamente ANTES de o check
 * começar. Todos os processos (API, workers) usam a mesma fonte de tempo, então não há desvio de relógio entre máquinas
 * e a ordem entre checks do mesmo monitor é a ordem de INÍCIO. O Postgres devolve microssegundos; o Prisma/coluna
 * `timestamp(3)` guarda milissegundos, e é nessa resolução que a comparação é feita (empate = ver `isStale`).
 */
const observationClock = async (): Promise<Date> => {
  const rows = await prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`

  return rows[0].now
}

/**
 * Guarda monotônica: uma observação só pode alterar o estado do monitor se for ESTRITAMENTE mais nova que a última já
 * aplicada (`Endpoint.lastCheckedAt`). Empate (mesmo milissegundo) conta como obsoleta: o primeiro a confirmar vence e o
 * segundo é descartado, sem flip-flop. `lastCheckedAt` só avança por observações aceitas, então um resultado obsoleto
 * nunca o adianta.
 */
export const isStale = (observedAt: Date, lastAppliedAt: Date | null): boolean => lastAppliedAt !== null && observedAt.getTime() <= lastAppliedAt.getTime()

/**
 * Um check, em três passos independentes (01C.7):
 *  1. o `HealthCheck` é gravado sozinho: um resultado válido nunca é desfeito por falha de incidente, alerta ou entrega;
 *  2. UMA transação (com lock da linha do monitor) grava o novo status, o incidente e a intenção de alerta: ou tudo, ou
 *     nada. Se falhar, o status NÃO muda e a transição é detectada de novo no retry/próximo check. O lock serializa
 *     checks concorrentes do mesmo monitor: só um deles enxerga a transição (sem incidente nem alerta duplicados);
 *  3. depois do commit, a entrega externa (Discord/Telegram/SMTP), que pode falhar sem afetar nada acima.
 */
export const processEndpointHealthCheck = async (endpoint: HealthCheckEndpoint, signal?: AbortSignal) => {
  const observedAt = await observationClock()
  const deliveryMode = readAlertDeliveryMode()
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
      // O histórico é ordenado pela observação (início do check), não pela ordem em que as gravações terminaram.
      checkedAt: observedAt,
    },
  })

  const transition: TransitionOutcome = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ currentStatus: string | null; isActive: boolean; name: string; lastCheckedAt: Date | null }[]>`SELECT "currentStatus", "isActive", "name", "lastCheckedAt" FROM "Endpoint" WHERE "id" = ${endpoint.id} FOR UPDATE`
    const row = rows[0]

    if (!row || !row.isActive) {
      return null
    }

    // Revalidação DENTRO da transação, com o lock da linha já adquirido: o lease pode ter sido perdido enquanto a
    // transação esperava o lock. Lançar aqui desfaz a transação inteira (nada de status, incidente nem alerta).
    if (signal?.aborted) {
      throw new CheckDiscardedError()
    }

    // Observação mais antiga que a já aplicada: o resultado fica no histórico, mas não toca status, incidente, alerta
    // nem `lastCheckedAt`. O estado do monitor só reflete a observação mais nova.
    if (isStale(observedAt, row.lastCheckedAt)) {
      return { stale: true as const, currentStatus: row.currentStatus }
    }

    const previousStatus = row.currentStatus
    const changed = previousStatus !== null && previousStatus !== newStatus
    let intents: AlertIntent[] = []
    let durable = false
    // Fluxo de entrega escolhido pela configuração (padrão `inline`). No modo `durable` o alerta e a(s) AlertDelivery nascem
    // NESTA transação (status + incidente + alerta + entrega) e o runner NUNCA chama o provedor: um único responsável por entrega.
    const recordAlert = async (input: AlertInput) => {
      if (deliveryMode === 'durable') {
        durable = (await createAlertWithDeliveries(tx, input)).length > 0
      } else {
        intents = await createAlertIntents(tx, input)
      }
    }

    // `lastCheckedAt` = INÍCIO da observação aceita mais nova (não o instante da gravação). Só observações aceitas chegam aqui.
    await tx.endpoint.update({ where: { id: endpoint.id }, data: { currentStatus: newStatus, lastCheckedAt: observedAt } })

    if (changed && newStatus === 'DOWN') {
      // No máximo um incidente aberto por monitor, mesmo que um retry reprocesse a transição.
      const open = await tx.incident.findFirst({ where: { endpointId: endpoint.id, resolvedAt: null } })

      if (!open) {
        await tx.incident.create({ data: { endpointId: endpoint.id, startedAt: new Date(), errorCode: result.statusCode, errorMessage: result.errorMessage } })
      }

      await recordAlert({
        endpointId: endpoint.id,
        type: 'DOWN',
        message: sanitizeAlertText(`Endpoint ${describeMonitor(row.name, endpoint.url)} is DOWN. Error: ${result.errorMessage || result.statusCode}`),
      })
    }

    if (changed && newStatus === 'UP') {
      await recordAlert({
        endpointId: endpoint.id,
        type: 'UP_AGAIN',
        message: sanitizeAlertText(`Endpoint ${describeMonitor(row.name, endpoint.url)} recovered.`),
      })

      const resolvedAt = new Date()

      for (const incident of await tx.incident.findMany({ where: { endpointId: endpoint.id, resolvedAt: null } })) {
        await tx.incident.update({ where: { id: incident.id }, data: { resolvedAt, duration: Math.floor((resolvedAt.getTime() - incident.startedAt.getTime()) / 1000) } })
      }
    }

    return { stale: false as const, previousStatus, intents, durable, name: row.name }
  }).catch(async (error) => {
    if (error instanceof CheckDiscardedError) {
      // Resultado não confiável (lease perdido): nada dele permanece, nem no histórico.
      await prisma.healthCheck.deleteMany({ where: { id: healthCheck.id } }).catch((deleteError) => logSafeError('STATUS', deleteError, { stage: 'discard-history' }))
    }

    throw error
  })

  if (!transition) {
    return null
  }

  if (transition.stale) {
    return { healthCheck, result, previousStatus: transition.currentStatus, currentStatus: transition.currentStatus, stale: true as const }
  }

  if (transition.previousStatus !== null && transition.previousStatus !== newStatus) {
    // O aviso em tempo real é melhor esforço: Redis fora do ar não pode falhar um check já consistente no banco.
    await publishStatusChange(endpoint.id, newStatus).catch((error) => logSafeError('STATUS', error, { stage: 'publish' }))
  }

  if (transition.durable) {
    // Sinal best-effort DEPOIS do commit: nunca bloqueia nem falha o check (sem dispatcher, o próximo ciclo acha a entrega).
    signalDeliveries()
  } else {
    await deliverAlertIntents(transition.intents, signal)
  }

  return {
    healthCheck,
    result,
    previousStatus: transition.previousStatus,
    currentStatus: newStatus,
  }
}
