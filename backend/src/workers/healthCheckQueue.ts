import { Queue } from 'bullmq'
import { redisConnectionOptions } from '../lib/redis'
import { logSafeError } from '../lib/safeLog'

export const redisConnection = redisConnectionOptions

/**
 * O job carrega SÓ o id do monitor. URL, headers (inclusive Authorization), body e demais campos são lidos do banco no
 * momento da execução: nenhum segredo fica em Redis e uma edição vale para jobs já enfileirados. Jobs antigos, que
 * ainda carregam esses campos, têm os campos extras ignorados.
 */
export interface HealthCheckJob {
  endpointId: string
}

export const healthCheckQueue = new Queue<HealthCheckJob, void, 'check'>('health-checks', {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 2,
    backoff: {
      type: 'fixed',
      delay: 1000,
    },
    // Sem isto os jobs concluídos/falhos se acumulavam para sempre no Redis.
    removeOnComplete: { count: 100, age: 3600 },
    removeOnFail: { count: 200, age: 86_400 },
  },
})

healthCheckQueue.on('error', (error) => logSafeError('QUEUE', error))
