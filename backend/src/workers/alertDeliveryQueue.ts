import { Queue, type ConnectionOptions } from 'bullmq'
import { logSafeError } from '../lib/safeLog'
import { deliveryJobId } from '../services/alertDeliveryStore'

/**
 * Fila BullMQ dedicada às entregas (01C.12B-3). O payload é MÍNIMO (`deliveryId` e `claimToken`): a mensagem, o canal e o
 * monitor são lidos do PostgreSQL, a fonte da verdade, e nenhuma credencial nem conteúdo passa pelo Redis. `attempts: 1`:
 * o BullMQ não repete nada; quem decide tentativas, retry e recuperação é a tabela AlertDelivery. Nada acontece no import.
 */
export const ALERT_DELIVERY_QUEUE = 'alert-deliveries'

export type DeliveryJobData = { deliveryId: string; claimToken: string }

export type AlertDeliveryQueue = {
  /** Enfileira (idempotente por reserva: o mesmo claim vira um único job). Rejeita se o Redis não responder a tempo. */
  enqueue: (job: DeliveryJobData) => Promise<void>
  /** O Redis responde agora? Nunca lança. */
  ping: () => Promise<boolean>
  close: () => Promise<void>
}

export type QueueOptions = { connection: ConnectionOptions; name?: string; operationTimeoutMs?: number }

const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Queue operation timed out')), ms)

    work.then(
      (value) => (clearTimeout(timer), resolve(value)),
      (error) => (clearTimeout(timer), reject(error)),
    )
  })

export const createAlertDeliveryQueue = ({ connection, name = ALERT_DELIVERY_QUEUE, operationTimeoutMs = 3_000 }: QueueOptions): AlertDeliveryQueue => {
  const queue = new Queue<DeliveryJobData, void, 'deliver'>(name, {
    connection,
    defaultJobOptions: {
      attempts: 1,
      removeOnComplete: { count: 1_000, age: 3_600 },
      removeOnFail: { count: 1_000, age: 86_400 },
    },
  })

  queue.on('error', (error) => logSafeError('ALERT_QUEUE', error))

  return {
    enqueue: async ({ deliveryId, claimToken }) => {
      // Com o Redis fora do ar o ioredis enfileira o comando em memória e espera; o prazo evita travar o dispatcher. Se o
      // comando "tardio" chegar depois, o job carrega um token já substituído e o worker o descarta (fencing).
      await withTimeout(queue.add('deliver', { deliveryId, claimToken }, { jobId: deliveryJobId(deliveryId, claimToken) }), operationTimeoutMs)
    },
    ping: async () => {
      try {
        const client = (await withTimeout(queue.client, operationTimeoutMs)) as unknown as { ping: () => Promise<string> }

        return (await withTimeout(client.ping(), operationTimeoutMs)) === 'PONG'
      } catch {
        return false
      }
    },
    close: async () => {
      await queue.close()
    },
  }
}
