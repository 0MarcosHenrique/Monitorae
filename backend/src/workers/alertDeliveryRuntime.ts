import { randomUUID } from 'node:crypto'
import type { Worker, ConnectionOptions } from 'bullmq'
import type { PrismaClient } from '@prisma/client'
import { logSafeError } from '../lib/safeLog'
import type { AlertDeliveryConfig } from '../services/alertDeliveryConfig'
import { setDeliverySignal } from '../services/alertDeliverySignal'
import * as defaultStore from '../services/alertDeliveryStore'
import { attemptDelivery } from '../services/alertNotifier'
import { createRetryPolicy, type RetryPolicy } from '../services/alertRetryPolicy'
import { verifyRequiredMigrations } from '../services/migrationRequirements'
import { createAlertDeliveryQueue, type AlertDeliveryQueue } from './alertDeliveryQueue'
import { createAlertDeliveryWorker, createDeliveryProcessor } from './alertDeliveryWorker'
import { createAlertDispatcher, type AlertDispatcher } from './alertDispatcher'

/**
 * Runtime de notificações (01C.12B-3): monta fila + worker + dispatcher e controla o ciclo de vida. Nada é criado até `start()`.
 *  - `start()` é idempotente e ATÔMICO: se qualquer peça falhar, as já criadas são desfeitas e o erro é propagado (não sobra
 *    runtime parcialmente ativo);
 *  - `stop()` é idempotente e segue a ordem: (1) dispatcher para de iniciar ciclos e termina o corrente, (2) o worker deixa de
 *    aceitar jobs e espera os em andamento até `shutdownGraceMs` (depois aborta o sinal e fecha à força), (3) fila fechada.
 *    As conexões Redis deste runtime pertencem à fila e ao worker e fecham com eles; o Prisma e o publisher são do servidor.
 */
export type RuntimeDeps = {
  prisma: PrismaClient
  connection: ConnectionOptions
  config: AlertDeliveryConfig
  /** Pontos de injeção para testes (padrão: as implementações reais). */
  factories?: {
    createQueue?: () => AlertDeliveryQueue
    createWorker?: (processor: ReturnType<typeof createDeliveryProcessor>, signal: AbortSignal) => Pick<Worker, 'close' | 'on'>
    createDispatcher?: (queue: AlertDeliveryQueue) => AlertDispatcher
  }
  store?: typeof defaultStore
  /** Verificação de migrations (padrão: `verifyRequiredMigrations(prisma)`). Rejeitar = o runtime NÃO inicia (falha fechada). */
  verifyMigrations?: () => Promise<void>
  /** Política de retry (padrão: construída da configuração). RNG injetável nos testes. */
  retryPolicy?: RetryPolicy
  attempt?: Parameters<typeof createDeliveryProcessor>[0]['attempt']
  now?: () => Date
}

export type AlertDeliveryRuntime = {
  start: () => Promise<void>
  stop: () => Promise<void>
  /** Sinal best-effort para o dispatcher (ver alertDeliverySignal). */
  notify: () => void
  readonly state: 'idle' | 'starting' | 'running' | 'stopping' | 'stopped'
  readonly dispatcher: AlertDispatcher | null
}

const raceWithTimeout = async (work: Promise<unknown>, ms: number): Promise<boolean> => {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), ms)
  })
  const result = await Promise.race([work.then(() => 'done' as const), timeout])

  clearTimeout(timer)

  return result === 'done'
}

export const createAlertDeliveryRuntime = (deps: RuntimeDeps): AlertDeliveryRuntime => {
  const { config } = deps
  const store = deps.store ?? defaultStore
  let state: AlertDeliveryRuntime['state'] = 'idle'
  let startPromise: Promise<void> | null = null
  let stopPromise: Promise<void> | null = null
  let queue: AlertDeliveryQueue | null = null
  let worker: Pick<Worker, 'close' | 'on'> | null = null
  let dispatcher: AlertDispatcher | null = null
  const abort = new AbortController()

  const teardown = async () => {
    // 1. Dispatcher: nenhum ciclo novo; espera o corrente.
    setDeliverySignal(null)
    await dispatcher?.stop().catch((error) => logSafeError('ALERT_RUNTIME', error, { stage: 'stop-dispatcher' }))

    // 2. Worker: não aceita mais jobs e espera os em andamento dentro do prazo; depois aborta e fecha à força.
    if (worker) {
      const closing = worker.close().catch((error) => logSafeError('ALERT_RUNTIME', error, { stage: 'close-worker' }))

      if (!(await raceWithTimeout(closing, config.shutdownGraceMs))) {
        abort.abort()
        await raceWithTimeout(worker.close(true).catch(() => undefined), 5_000)
      }
    }

    // 3. Fila.
    await queue?.close().catch((error) => logSafeError('ALERT_RUNTIME', error, { stage: 'close-queue' }))
    queue = null
    worker = null
    dispatcher = null
  }

  const start = (): Promise<void> => {
    if (state === 'stopping' || state === 'stopped') return Promise.reject(new Error('Alert delivery runtime was stopped'))
    if (startPromise) return startPromise

    state = 'starting'
    startPromise = (async () => {
      try {
        // Falha fechada: com migration pendente nada é criado (nem fila, nem worker, nem dispatcher) e nada é aplicado.
        await (deps.verifyMigrations ?? (() => verifyRequiredMigrations(deps.prisma)))()

        const retryPolicy = deps.retryPolicy ?? createRetryPolicy({ delaysMs: config.retryDelaysMs, jitter: config.retryJitter })

        queue = deps.factories?.createQueue?.() ?? createAlertDeliveryQueue({ connection: deps.connection })

        const processor = createDeliveryProcessor({
          prisma: deps.prisma,
          store,
          attempt: deps.attempt ?? attemptDelivery,
          retryPolicy,
          infraRetryDelayMs: config.retryDelayMs,
          minLeaseToStartMs: config.minLeaseToStartMs,
          now: deps.now,
        })

        worker = deps.factories?.createWorker?.(processor, abort.signal) ?? createAlertDeliveryWorker({ connection: deps.connection, processor, concurrency: config.concurrency, signal: abort.signal })
        dispatcher =
          deps.factories?.createDispatcher?.(queue) ??
          createAlertDispatcher({
            prisma: deps.prisma,
            store,
            queue,
            intervalMs: config.dispatchIntervalMs,
            batchSize: config.batchSize,
            maxInFlight: config.maxInFlight,
            maxPerUser: config.maxPerUser,
            maxPerChannel: config.maxPerChannel,
            pendingCeilingPerUser: config.pendingCeilingPerUser,
            orderOverrunMs: config.orderOverrunMs,
            retryPolicy,
            leaseMs: config.leaseMs,
            retryDelayMs: config.retryDelayMs,
            claimedBy: `dispatcher-${randomUUID().slice(0, 8)}`,
            now: deps.now,
          })

        dispatcher.start()
        setDeliverySignal(() => dispatcher?.notify())
        state = 'running'
      } catch (error) {
        // Inicialização parcial: desfaz o que já subiu e deixa o runtime inutilizável (sem timers nem workers órfãos).
        await teardown().catch(() => undefined)
        state = 'stopped'
        throw error
      }
    })()

    return startPromise
  }

  const stop = (): Promise<void> => {
    if (stopPromise) return stopPromise
    if (state === 'idle') {
      state = 'stopped'

      return Promise.resolve()
    }

    state = 'stopping'
    stopPromise = (startPromise ?? Promise.resolve()).catch(() => undefined).then(teardown).then(() => {
      state = 'stopped'
    })

    return stopPromise
  }

  return {
    start,
    stop,
    notify: () => dispatcher?.notify(),
    get state() {
      return state
    },
    get dispatcher() {
      return dispatcher
    },
  }
}
