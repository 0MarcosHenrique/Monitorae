import Redis, { RedisOptions } from 'ioredis'
import { config } from '../config'
import { logSafeError } from './safeLog'

/**
 * Única fonte de configuração Redis (autenticada) para BullMQ, scheduler,
 * worker e pub/sub. Nenhum outro módulo deve ler REDIS_URL diretamente.
 */
export const redisConnectionOptions = config.redis

export const createRedisClient = (label: string, overrides: RedisOptions = {}) => {
  const client = new Redis({ ...redisConnectionOptions, ...overrides })

  client.on('error', (error) => logSafeError('REDIS', error, { client: label }))

  return client
}
