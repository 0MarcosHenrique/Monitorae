import type { PrismaClient } from '@prisma/client'
import { logSafeError } from '../lib/safeLog'
import type * as StoreModule from '../services/alertDeliveryStore'
import type { AlertDeliveryQueue } from './alertDeliveryQueue'

/**
 * Dispatcher (01C.12B-3): ciclo curto e periódico que leva entregas devidas do PostgreSQL até a fila, NESTA ordem:
 *   1. recupera claims vencidos;  2. confirma que o Redis responde;  3. reivindica um lote limitado, respeitando o TETO GLOBAL
 *   (transação curta, já confirmada quando a função volta);  4. SÓ ENTÃO enfileira cada claim.
 * Nenhuma chamada ao Redis ou ao provedor acontece dentro de transação. Redis indisponível não gasta tentativas de entrega:
 * o ciclo nem reivindica (ping) e, se um enqueue falhar depois do claim, a reserva é devolvida sem iniciar
 * (`releaseUnstarted`: conta no orçamento `infraFailures`, que tem teto) e o dispatcher recua exponencialmente.
 * Nada é criado no import; `start`/`stop` são explícitos, idempotentes e `stop` espera o ciclo em andamento.
 */
type Store = Pick<typeof StoreModule, 'recoverExpired' | 'claimDueWithinCapacity' | 'releaseUnstarted'>

export type DispatcherDeps = {
  prisma: Pick<PrismaClient, '$transaction' | '$queryRaw'>
  store: Store
  queue: Pick<AlertDeliveryQueue, 'enqueue' | 'ping'>
  intervalMs: number
  batchSize: number
  maxInFlight: number
  leaseMs: number
  retryDelayMs: number
  claimedBy: string
  /** Relógio injetável (testes). Ausente = relógio do banco para as operações de estado. */
  now?: () => Date
  /** Recuo inicial/máximo quando o Redis falha. */
  backoffInitialMs?: number
  backoffMaxMs?: number
}

export type TickResult = { recovered: number; claimed: number; enqueued: number; releasedOnEnqueueFailure: number; redisDown: boolean; skippedByBackoff: boolean }

export type AlertDispatcher = {
  /** Um ciclo (ciclos concorrentes são coalescidos: nunca há dois em paralelo neste processo). */
  tick: () => Promise<TickResult>
  /** Sinal best-effort (ex.: depois de criar entregas): agenda um ciclo sem bloquear quem chamou. */
  notify: () => void
  start: () => void
  stop: () => Promise<void>
}

export const createAlertDispatcher = (deps: DispatcherDeps): AlertDispatcher => {
  const { prisma, store, queue } = deps
  const clock = () => deps.now?.() ?? new Date()
  const backoffInitial = deps.backoffInitialMs ?? 1_000
  const backoffMax = deps.backoffMaxMs ?? 30_000
  let timer: NodeJS.Timeout | null = null
  let running: Promise<TickResult> | null = null
  let rerun = false
  let stopped = true
  let backoffMs = 0
  let backoffUntil = 0

  const fail = () => {
    backoffMs = Math.min(backoffMs === 0 ? backoffInitial : backoffMs * 2, backoffMax)
    backoffUntil = Date.now() + backoffMs
  }
  const succeed = () => {
    backoffMs = 0
    backoffUntil = 0
  }

  const cycle = async (): Promise<TickResult> => {
    const result: TickResult = { recovered: 0, claimed: 0, enqueued: 0, releasedOnEnqueueFailure: 0, redisDown: false, skippedByBackoff: false }
    const retryAt = new Date(clock().getTime() + deps.retryDelayMs)

    // 1. Recuperação de claims vencidos (independe do Redis: devolve entregas ao estado devido).
    const recovered = await store.recoverExpired(prisma, { retryAt, now: deps.now?.() })

    result.recovered = recovered.unknownOutcome + recovered.unstarted + recovered.failed

    if (Date.now() < backoffUntil) {
      result.skippedByBackoff = true

      return result
    }

    // 2. Sem Redis não se reivindica nada: nenhuma tentativa nem orçamento de infraestrutura é gasto.
    if (!(await queue.ping())) {
      fail()
      result.redisDown = true

      return result
    }

    // 3. Reserva (transação curta já confirmada ao retornar) respeitando o teto global.
    const claimed = await store.claimDueWithinCapacity(prisma, { limit: deps.batchSize, maxInFlight: deps.maxInFlight, claimedBy: deps.claimedBy, leaseMs: deps.leaseMs, now: deps.now?.() })

    result.claimed = claimed.length

    // 4. Enfileira só depois do commit. Falha: devolve a reserva sem iniciar e recua.
    for (const delivery of claimed) {
      try {
        await queue.enqueue({ deliveryId: delivery.id, claimToken: delivery.claimToken! })
        result.enqueued += 1
        succeed()
      } catch (error) {
        logSafeError('ALERT_DISPATCHER', error, { stage: 'enqueue' })
        fail()
        result.releasedOnEnqueueFailure += 1
        await store
          .releaseUnstarted(prisma, { id: delivery.id, claimToken: delivery.claimToken!, errorCode: 'ENQUEUE_FAILED', retryAt: new Date(clock().getTime() + Math.max(deps.retryDelayMs, backoffMs)), now: deps.now?.() })
          .catch((releaseError) => logSafeError('ALERT_DISPATCHER', releaseError, { stage: 'release' }))
      }
    }

    return result
  }

  const tick = (): Promise<TickResult> => {
    if (running) {
      rerun = true

      return running
    }

    running = cycle()
      .catch((error) => {
        logSafeError('ALERT_DISPATCHER', error, { stage: 'cycle' })

        return { recovered: 0, claimed: 0, enqueued: 0, releasedOnEnqueueFailure: 0, redisDown: false, skippedByBackoff: false }
      })
      .finally(() => {
        running = null

        if (rerun && !stopped) {
          rerun = false
          void tick()
        }
      })

    return running
  }

  const schedule = () => {
    if (stopped) return

    timer = setTimeout(() => {
      void tick().finally(schedule)
    }, deps.intervalMs)
    timer.unref()
  }

  return {
    tick,
    notify: () => {
      if (!stopped) void tick()
    },
    start: () => {
      if (!stopped) return

      stopped = false
      schedule()
    },
    stop: async () => {
      stopped = true
      rerun = false

      if (timer) clearTimeout(timer)

      timer = null
      await running
    },
  }
}
