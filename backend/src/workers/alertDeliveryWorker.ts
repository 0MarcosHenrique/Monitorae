import { Worker, type ConnectionOptions } from 'bullmq'
import type { PrismaClient } from '@prisma/client'
import { logSafeError } from '../lib/safeLog'
import type { DeliveryOutcome } from '../services/alertDeliveryOutcome'
import type * as StoreModule from '../services/alertDeliveryStore'
import { isChannelConfigured, type AlertChannel } from '../services/alertNotifier'
import { createRetryPolicy, type RetryPolicy } from '../services/alertRetryPolicy'
import { ALERT_DELIVERY_QUEUE } from './alertDeliveryQueue'

/**
 * Notification worker (01C.12B-3). `createDeliveryProcessor` devolve a função que processa UM job; `createAlertDeliveryWorker`
 * a liga ao BullMQ. Nada é criado no import. A lógica de claim, início exclusivo e CAS vive em `alertDeliveryStore` (aqui só
 * se orquestra). Regras:
 *  - o payload é validado (só ids); nada confiável vem do job: tudo é relido do PostgreSQL;
 *  - o provedor só é chamado depois de `beginAttempt` devolver a linha (token, lease, monitor ativo, direito exclusivo);
 *  - o resultado é gravado por CAS com o mesmo token; um worker antigo/tardio é recusado e não toca em nada;
 *  - o processador nunca lança: qualquer falha é registrada só com dados seguros e a linha segue o ciclo de lease/recuperação.
 */
type Store = Pick<typeof StoreModule, 'loadDeliveryForWorker' | 'beginAttempt' | 'completeSent' | 'completeRetry' | 'completeFailed' | 'completeSkipped' | 'releaseUnstarted' | 'cancelUnstartedForEndpoint'>
type Attempt = (channel: AlertChannel, message: string, options: { signal?: AbortSignal; delivery?: { deliveryId: string; eventAt: Date; now?: Date; earlierPending?: boolean } }) => Promise<DeliveryOutcome>

export type ProcessorDeps = {
  prisma: Pick<PrismaClient, '$queryRaw' | '$transaction'>
  store: Store
  attempt: Attempt
  /** Política de retry (backoff exponencial com jitter + Retry-After). Padrão: `createRetryPolicy()`. */
  retryPolicy?: RetryPolicy
  /** Espera FIXA para qualquer retry (testes/compatibilidade); quando presente substitui a política. */
  retryDelayMs?: number
  /** Espera após falha de infraestrutura antes de iniciar (lease curto). Padrão: `retryDelayMs` ou 30 s. */
  infraRetryDelayMs?: number
  /** Lease mínimo exigido para iniciar: precisa cobrir o prazo do provedor. */
  minLeaseToStartMs: number
  /** Configuração efetiva do canal (padrão: `isChannelConfigured`; injetável para testar a corrida de configuração). */
  isConfigured?: (channel: AlertChannel) => boolean
  /** Relógio injetável (testes). Ausente = relógio do banco. */
  now?: () => Date
}

export type ProcessResult =
  | 'INVALID_PAYLOAD'
  | 'NOT_FOUND'
  | 'STALE_CLAIM'
  | 'CANCELLED_INACTIVE'
  | 'LEASE_TOO_SHORT'
  | 'NOT_STARTED'
  | 'SENT'
  | 'FAILED'
  | 'SKIPPED_NOT_CONFIGURED'
  | 'RETRY'
  | 'UNKNOWN_RETRY'
  | 'EXHAUSTED'
  | 'FINALIZE_REFUSED'
  | 'ERROR'

const ID = /^[A-Za-z0-9-]{8,64}$/

export const parseJobPayload = (data: unknown): { deliveryId: string; claimToken: string } | null => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null

  const { deliveryId, claimToken, ...extra } = data as Record<string, unknown>

  if (Object.keys(extra).length > 0 || typeof deliveryId !== 'string' || typeof claimToken !== 'string' || !ID.test(deliveryId) || !ID.test(claimToken)) return null

  return { deliveryId, claimToken }
}

export const createDeliveryProcessor = (deps: ProcessorDeps) => {
  const { prisma, store, attempt } = deps
  const clock = () => deps.now?.()
  const policy = deps.retryPolicy ?? createRetryPolicy()
  const at = (ms: number) => new Date((clock() ?? new Date()).getTime() + ms)
  const infraRetryAt = () => at(deps.infraRetryDelayMs ?? deps.retryDelayMs ?? 30_000)
  /** Retry de um resultado: o intervalo depende de quantas tentativas efetivas já foram contadas. */
  const retryAt = (attempts: number, retryAfterSec?: number) => at(deps.retryDelayMs ?? policy({ attempts, retryAfterSec }))

  return async (data: unknown, signal?: AbortSignal): Promise<ProcessResult> => {
    const payload = parseJobPayload(data)

    if (!payload) return 'INVALID_PAYLOAD'

    const { deliveryId, claimToken } = payload

    try {
      const loaded = await store.loadDeliveryForWorker(prisma, deliveryId, clock())

      if (!loaded) return 'NOT_FOUND'

      const { delivery } = loaded

      // Job de um claim que já não é o vigente (expirou, foi recuperado, cancelado ou finalizado): não faz nada.
      if (delivery.status !== 'PROCESSING' || delivery.claimToken !== claimToken || delivery.attemptStartedAt !== null) return 'STALE_CLAIM'

      if (!loaded.endpointActive) {
        await store.cancelUnstartedForEndpoint(prisma, { endpointId: delivery.endpointId, now: clock() })

        return 'CANCELLED_INACTIVE'
      }

      // Lease curto demais para cobrir o prazo do provedor: devolve a reserva sem gastar tentativa efetiva.
      if (loaded.leaseRemainingMs === null || loaded.leaseRemainingMs < deps.minLeaseToStartMs) {
        await store.releaseUnstarted(prisma, { id: deliveryId, claimToken, errorCode: 'LEASE_TOO_SHORT', retryAt: infraRetryAt(), now: clock() })

        return 'LEASE_TOO_SHORT'
      }

      // Canal sem configuração efetiva: SKIPPED sob o claim vigente, SEM iniciar tentativa (attempts intacto, nenhuma chamada
      // externa). Recusado (claim já não é nosso) = nada a fazer. Se a configuração mudar entre esta checagem e o envio, o
      // notificador devolve NOT_CONFIGURED com a tentativa JÁ iniciada: aí ela não pode virar SKIPPED e termina FAILED (ver finalize).
      if (!(deps.isConfigured ?? isChannelConfigured)(delivery.channel)) {
        return (await store.completeSkipped(prisma, { id: deliveryId, claimToken, now: clock() })) ? 'SKIPPED_NOT_CONFIGURED' : 'FINALIZE_REFUSED'
      }

      // Direito exclusivo de iniciar. Recusado = não chama o provedor.
      const started = await store.beginAttempt(prisma, { id: deliveryId, claimToken, now: clock() })

      if (!started) return 'NOT_STARTED'

      const outcome = await attempt(delivery.channel, loaded.message, { signal, delivery: { deliveryId, eventAt: loaded.eventAt, now: clock(), earlierPending: loaded.earlierUnconfirmed } })

      return await finalize(deps, deliveryId, claimToken, started.attempts, outcome, retryAt)
    } catch (error) {
      // Nunca propaga: a linha continua em PROCESSING e o lease/recuperação a resolve (UNKNOWN se já tinha começado).
      logSafeError('ALERT_WORKER', error, { stage: 'process' })

      return 'ERROR'
    }
  }
}

const finalize = async (deps: ProcessorDeps, id: string, claimToken: string, attempts: number, outcome: DeliveryOutcome, retryAtFor: (attempts: number, retryAfterSec?: number) => Date): Promise<ProcessResult> => {
  const { prisma, store } = deps
  const now = deps.now?.()

  switch (outcome.kind) {
    case 'ACCEPTED':
      return (await store.completeSent(prisma, { id, claimToken, now })) ? 'SENT' : 'FINALIZE_REFUSED'
    case 'PERMANENT':
      return (await store.completeFailed(prisma, { id, claimToken, errorCode: outcome.code, httpStatus: outcome.httpStatus, now })) ? 'FAILED' : 'FINALIZE_REFUSED'
    case 'NOT_CONFIGURED':
      // Corrida rara: a configuração sumiu DEPOIS da checagem e da `beginAttempt`. A tentativa já está contada e uma tentativa
      // iniciada não pode ser SKIPPED (trigger), então termina FAILED/NOT_CONFIGURED. O caso normal é tratado antes de começar.
      return (await store.completeFailed(prisma, { id, claimToken, errorCode: 'NOT_CONFIGURED', now })) ? 'SKIPPED_NOT_CONFIGURED' : 'FINALIZE_REFUSED'
    case 'TRANSIENT': {
      // Backoff exponencial com jitter; Retry-After sanitizado só alonga. Esgotadas as tentativas, completeRetry grava FAILED
      // (o código sanitizado do último erro fica como motivo).
      const row = await store.completeRetry(prisma, { id, claimToken, errorCode: outcome.code, httpStatus: outcome.httpStatus, retryAt: retryAtFor(attempts, outcome.retryAfterSec), now })

      return row ? (row.status === 'FAILED' ? 'EXHAUSTED' : 'RETRY') : 'FINALIZE_REFUSED'
    }
    case 'UNKNOWN': {
      // Resultado desconhecido: a mensagem PODE ter saído. Reagenda com a marca explícita (a tentativa já foi contada). O retry pode
      // duplicar a mensagem externa (mesma Ref/Message-ID): risco documentado.
      const row = await store.completeRetry(prisma, { id, claimToken, errorCode: 'OUTCOME_UNKNOWN', retryAt: retryAtFor(attempts), now })

      return row ? (row.status === 'FAILED' ? 'EXHAUSTED' : 'UNKNOWN_RETRY') : 'FINALIZE_REFUSED'
    }
  }
}

export type WorkerOptions = { connection: ConnectionOptions; processor: ReturnType<typeof createDeliveryProcessor>; concurrency: number; name?: string; signal?: AbortSignal }

/** Liga o processador ao BullMQ. `concurrency` é LOCAL a este processo; o teto global é o do claim (ver dispatcher). */
export const createAlertDeliveryWorker = ({ connection, processor, concurrency, name = ALERT_DELIVERY_QUEUE, signal }: WorkerOptions): Worker => {
  const worker = new Worker(name, async (job) => (await processor(job.data, signal)) as unknown as void, {
    connection,
    concurrency,
    // Um job travado não é reprocessado pelo BullMQ: o PostgreSQL (lease + recuperação) decide o destino da entrega.
    maxStalledCount: 0,
  })

  worker.on('error', (error) => logSafeError('ALERT_WORKER', error, { stage: 'worker' }))

  return worker
}
