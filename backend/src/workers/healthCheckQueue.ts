import { Queue } from 'bullmq'
import { redisConnectionOptions } from '../lib/redis'
import { logSafeError } from '../lib/safeLog'

export const redisConnection = redisConnectionOptions

export interface HealthCheckJob {
  endpointId: string
  url: string
  method: string
  headers?: object
  body?: object
  expectedStatus: number[]
  timeout: number
  expectedBodyContains?: string
}

export const healthCheckQueue = new Queue<HealthCheckJob, void, 'check'>('health-checks', {
  connection: redisConnection,
  defaultJobOptions: {
    attempts: 2,
    backoff: {
      type: 'fixed',
      delay: 1000,
    },
  },
})

healthCheckQueue.on('error', (error) => logSafeError('QUEUE', error))
