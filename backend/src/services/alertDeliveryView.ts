/**
 * Representação PÚBLICA de um alerta com o estado da sua entrega durável (01C.12B-5).
 *
 * Contrato (aditivo; `sent`/`sentAt` continuam exatamente como o fluxo anterior os grava):
 *   alert = { id, endpointId, type, channel, message, sent, sentAt, createdAt,
 *             legacy: boolean,                    // true = alerta SEM AlertDelivery (fluxo inline/anterior)
 *             delivery: null | { deliveryId, status, channel, attempts, maxAttempts, nextAttemptAt, sentAt,
 *                                lastErrorCode, lastHttpStatus, createdAt } }
 * A seleção é por LISTA BRANCA: `claimToken`, `claimedBy`, `claimExpiresAt`, `attemptStartedAt`, `seq`, `userId`, `channelRef`,
 * `infraFailures`, `updatedAt` e o modelo Prisma inteiro nunca saem daqui. Nenhum BigInt é serializado.
 */
export const DELIVERY_PUBLIC_SELECT = {
  id: true,
  status: true,
  channel: true,
  attempts: true,
  maxAttempts: true,
  nextAttemptAt: true,
  sentAt: true,
  lastErrorCode: true,
  lastHttpStatus: true,
  createdAt: true,
} as const

type DeliveryRecord = {
  id: string
  status: string
  channel: string
  attempts: number
  maxAttempts: number
  nextAttemptAt: Date
  sentAt: Date | null
  lastErrorCode: string | null
  lastHttpStatus: number | null
  createdAt: Date
}

type AlertRecord = {
  id: string
  endpointId: string
  type: string
  channel: string
  message: string
  sent: boolean
  sentAt: Date | null
  createdAt: Date
  deliveries?: DeliveryRecord[]
}

export type PublicDelivery = {
  deliveryId: string
  status: string
  channel: string
  attempts: number
  maxAttempts: number
  /** Só quando aplicável: entrega PENDING (aguardando a próxima tentativa). */
  nextAttemptAt: Date | null
  sentAt: Date | null
  lastErrorCode: string | null
  lastHttpStatus: number | null
  createdAt: Date
}

export type PublicAlert = Omit<AlertRecord, 'deliveries'> & { legacy: boolean; delivery: PublicDelivery | null }

/** Os códigos vêm de um conjunto fechado (CHECK no banco), mas a API só os repassa se tiverem exatamente esta forma. */
const SAFE_CODE = /^[A-Z0-9_]{1,64}$/

export const toPublicDelivery = (d: DeliveryRecord): PublicDelivery => ({
  deliveryId: d.id,
  status: d.status,
  channel: d.channel,
  attempts: d.attempts,
  maxAttempts: d.maxAttempts,
  nextAttemptAt: d.status === 'PENDING' ? d.nextAttemptAt : null,
  sentAt: d.status === 'SENT' ? d.sentAt : null,
  lastErrorCode: d.lastErrorCode !== null && SAFE_CODE.test(d.lastErrorCode) ? d.lastErrorCode : null,
  lastHttpStatus: d.lastHttpStatus !== null && Number.isInteger(d.lastHttpStatus) && d.lastHttpStatus >= 100 && d.lastHttpStatus <= 599 ? d.lastHttpStatus : null,
  createdAt: d.createdAt,
})

export const toPublicAlert = (alert: AlertRecord): PublicAlert => {
  const delivery = alert.deliveries?.[0]

  return {
    id: alert.id,
    endpointId: alert.endpointId,
    type: alert.type,
    channel: alert.channel,
    message: alert.message,
    sent: alert.sent,
    sentAt: alert.sentAt,
    createdAt: alert.createdAt,
    legacy: delivery === undefined,
    delivery: delivery ? toPublicDelivery(delivery) : null,
  }
}
