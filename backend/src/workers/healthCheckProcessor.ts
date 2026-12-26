import { DelayedError, Job, Worker } from 'bullmq'
import { prisma } from '../lib/prisma'
import { createRedisClient } from '../lib/redis'
import { HealthCheckJob, redisConnection } from './healthCheckQueue'
import { processEndpointHealthCheck } from '../services/healthCheckRunner'
import { logSafeError, safeUrlLabel } from '../lib/safeLog'
import { LIMITS } from '../security/limits'

const log = {
  success: (msg: string) => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`),
  error: (msg: string) => console.log(`\x1b[31m[ERROR]\x1b[0m ${msg}`),
  warn: (msg: string) => console.log(`\x1b[33m[WARN]\x1b[0m ${msg}`),
}

/**
 * Isolamento entre usuários: cada worker processa até `workerConcurrency` jobs ao mesmo tempo, mas um mesmo usuário
 * ocupa no máximo `workerInFlightPerUser` desses slots. O excesso é ADIADO (não descartado) por alguns segundos, de modo
 * que monitores lentos de um usuário não impedem os demais de serem checados. O contador fica no Redis (vale entre
 * workers) com validade curta: se um worker morrer no meio de um check, o contador se corrige sozinho.
 */
const limitsRedis = createRedisClient('worker-limits')
const ACQUIRE = `
local count = redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], ARGV[1])
return count
`
const RELEASE = `
local count = redis.call('DECR', KEYS[1])
if count <= 0 then redis.call('DEL', KEYS[1]) end
return count
`
const SLOT_TTL_MS = 60_000
const DEFER_MS = 2_000

const slotKey = (userId: string) => `monitorae:worker:inflight:${userId}`

/** Tentativas atrasadas: um job que ficou parado muito além do seu intervalo é descartado em vez de rodar em rajada. */
export const isStaleJob = (job: Pick<Job, 'timestamp' | 'processedOn' | 'opts'>, intervalSeconds: number, now = Date.now()) => {
  const scheduledFor = job.timestamp + (job.opts?.delay ?? 0)
  const lagMs = (job.processedOn ?? now) - scheduledFor

  return lagMs > Math.max(2 * intervalSeconds * 1000, 60_000)
}

export const processHealthCheckJob = async (job: Job<HealthCheckJob>, token?: string) => {
  const endpoint = await prisma.endpoint.findUnique({ where: { id: job.data.endpointId } })

  if (!endpoint || !endpoint.isActive) {
    log.warn(`Endpoint ${job.data.endpointId} does not exist or is inactive.`)
    return
  }

  if (isStaleJob(job, endpoint.interval)) {
    log.warn(`Skipping a stale check job (${safeUrlLabel(endpoint.url)})`)
    return
  }

  const key = slotKey(endpoint.userId)
  const inFlight = (await limitsRedis.eval(ACQUIRE, 1, key, SLOT_TTL_MS)) as number

  if (inFlight > LIMITS.workerInFlightPerUser) {
    await limitsRedis.eval(RELEASE, 1, key)
    await job.moveToDelayed(Date.now() + DEFER_MS + Math.floor(Math.random() * 500), token)

    throw new DelayedError()
  }

  try {
    const processed = await processEndpointHealthCheck(endpoint)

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
  } finally {
    await limitsRedis.eval(RELEASE, 1, key).catch((error) => logSafeError('WORKER', error, { stage: 'release-slot' }))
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
