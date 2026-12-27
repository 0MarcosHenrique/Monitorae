import { DelayedError, Job, Worker } from 'bullmq'
import { prisma } from '../lib/prisma'
import { createRedisClient } from '../lib/redis'
import { HealthCheckJob, redisConnection } from './healthCheckQueue'
import { CheckDiscardedError, processEndpointHealthCheck } from '../services/healthCheckRunner'
import { logSafeError, safeUrlLabel } from '../lib/safeLog'
import { LIMITS } from '../security/limits'
import { removeEndpointJob, schedulerId } from './scheduler'
import { createUserSlots } from './userSlots'

const log = {
  success: (msg: string) => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`),
  error: (msg: string) => console.log(`\x1b[31m[ERROR]\x1b[0m ${msg}`),
  warn: (msg: string) => console.log(`\x1b[33m[WARN]\x1b[0m ${msg}`),
}

/**
 * Isolamento entre usuários: cada worker processa até `workerConcurrency` jobs ao mesmo tempo, mas um mesmo usuário
 * ocupa no máximo `workerInFlightPerUser` desses slots, em TODOS os workers. O excesso é ADIADO (não descartado) por
 * alguns segundos. Os slots têm dono e lease individual (ver userSlots.ts): um worker que morre libera o slot sozinho
 * quando o lease vence, tentativas negadas não prolongam nada e um job antigo nunca libera o slot de outro.
 */
const limitsRedis = createRedisClient('worker-limits')
export const userSlots = createUserSlots(
  limitsRedis,
  { limit: LIMITS.workerInFlightPerUser, leaseMs: LIMITS.workerSlotLeaseMs, renewMs: LIMITS.workerSlotRenewMs, maxHoldMs: LIMITS.workerSlotMaxHoldMs },
  (event, details) => log.warn(`[SLOTS] ${event}${details?.reason ? ` (${String(details.reason)})` : ''}`),
)

const DEFER_MS = 2_000

/** Tentativas atrasadas: um job que ficou parado muito além do seu intervalo é descartado em vez de rodar em rajada. */
export const isStaleJob = (job: Pick<Job, 'timestamp' | 'processedOn' | 'opts'>, intervalSeconds: number, now = Date.now()) => {
  const scheduledFor = job.timestamp + (job.opts?.delay ?? 0)
  const lagMs = (job.processedOn ?? now) - scheduledFor

  return lagMs > Math.max(2 * intervalSeconds * 1000, 60_000)
}

/**
 * Origem do job. Jobs sem `opts.repeat` (manuais/diretos) sempre rodam. Jobs de agendamento só rodam se vieram do
 * agendamento ATUAL do monitor (id `repeat:health-check-<id>:<ts>`) e com o intervalo vigente: um job de repeatable
 * legado ou de um intervalo já substituído não executa check (não há frequência extra por editar o intervalo).
 */
export const jobOrigin = (job: Pick<Job, 'id' | 'opts'>, endpointId: string, intervalSeconds: number): 'direct' | 'scheduled' | 'legacy' | 'superseded' => {
  const repeat = job.opts?.repeat as { every?: number } | undefined

  if (!repeat) return 'direct'
  if (!String(job.id ?? '').startsWith(`repeat:${schedulerId(endpointId)}:`)) return 'legacy'
  if (repeat.every !== undefined && repeat.every !== intervalSeconds * 1000) return 'superseded'

  return 'scheduled'
}

export const processHealthCheckJob = async (job: Job<HealthCheckJob>, token?: string) => {
  const endpoint = await prisma.endpoint.findUnique({ where: { id: job.data.endpointId } })

  if (!endpoint || !endpoint.isActive) {
    log.warn(`Endpoint ${job.data.endpointId} does not exist or is inactive.`)

    // Autocorreção: um agendamento órfão (ex.: a exclusão não conseguiu falar com o Redis) se remove sozinho.
    if (job.opts?.repeat) {
      await removeEndpointJob(job.data.endpointId).catch((error) => logSafeError('WORKER', error, { stage: 'remove-orphan-scheduler' }))
    }

    return
  }

  const origin = jobOrigin(job, endpoint.id, endpoint.interval)

  if (origin === 'legacy' || origin === 'superseded') {
    log.warn(`Skipping a ${origin} scheduled job (${safeUrlLabel(endpoint.url)})`)
    return
  }

  if (isStaleJob(job, endpoint.interval)) {
    log.warn(`Skipping a stale check job (${safeUrlLabel(endpoint.url)})`)
    return
  }

  const outcome = await userSlots.run(endpoint.userId, async (signal) => {
    try {
      return await processEndpointHealthCheck(endpoint, signal)
    } catch (error) {
      if (error instanceof CheckDiscardedError) {
        return 'discarded' as const
      }

      throw error
    }
  })

  if (!outcome.acquired) {
    await job.moveToDelayed(Date.now() + DEFER_MS + Math.floor(Math.random() * 500), token)

    throw new DelayedError()
  }

  const processed = outcome.value

  if (processed === 'discarded') {
    log.warn(`Check discarded: slot lease lost (${safeUrlLabel(endpoint.url)})`)
    return
  }

  if (!processed) {
    log.warn(`Endpoint ${endpoint.id} does not exist or is inactive.`)
    return
  }

  if (processed.previousStatus && processed.previousStatus !== processed.currentStatus) {
    log.warn(`Status changed from ${processed.previousStatus} to ${processed.currentStatus} (${safeUrlLabel(endpoint.url)})`)
  }

  if (processed.result.isUp) {
    log.success(`${safeUrlLabel(endpoint.url)} -> [${processed.result.statusCode}] ${processed.result.latency.toFixed(2)}ms`)
  } else {
    log.error(`${safeUrlLabel(endpoint.url)} -> [${processed.result.statusCode || 'FAILED'}] ${processed.result.errorMessage}`)
  }
}

export const healthCheckWorker = new Worker<HealthCheckJob>('health-checks', processHealthCheckJob, {
  connection: redisConnection,
  concurrency: LIMITS.workerConcurrency,
})

healthCheckWorker.on('error', (error) => logSafeError('WORKER', error))

/** Encerra o worker e o cliente Redis dos limites (desligamento limpo e testes de integração). */
export const closeHealthCheckWorker = async () => {
  await healthCheckWorker.close()
  limitsRedis.disconnect()
}
