/**
 * Apresentação do estado de entrega de um alerta (01C.12B-5). Funções puras: recebem o que a API devolve e produzem rótulo,
 * tom visual e textos. Regras:
 *  - "Delivered" significa que o PROVEDOR ACEITOU a mensagem; não é confirmação de leitura.
 *  - PROCESSING pode ser só uma reserva: nunca se afirma que a requisição externa está em andamento.
 *  - OUTCOME_UNKNOWN não é confirmação nem negação: a mensagem pode ou não ter chegado.
 *  - Alerta legado (sem AlertDelivery) nunca aparece como aguardando retry automático.
 *  - Códigos internos viram texto controlado; nada bruto de provedor ou biblioteca é exibido.
 */
export type DeliveryView = {
  deliveryId: string
  status: 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED' | 'SKIPPED' | 'CANCELLED' | string
  channel: string
  attempts: number
  maxAttempts: number
  nextAttemptAt: string | null
  sentAt: string | null
  lastErrorCode: string | null
  lastHttpStatus: number | null
  createdAt: string
}

export type AlertView = {
  id: string
  type: string
  channel: string
  message: string
  sent: boolean
  sentAt?: string | null
  createdAt: string
  legacy?: boolean
  delivery?: DeliveryView | null
}

export type Tone = 'up' | 'down' | 'pending' | 'retry' | 'neutral'

export type DeliveryPresentation = {
  /** Texto do selo (sempre presente: a cor nunca é o único sinal). */
  label: string
  tone: Tone
  /** Linha explicativa curta. */
  summary: string
  /** "Attempt 2 of 6", só quando houve tentativa. */
  attempts: string | null
  /** Próxima tentativa (ISO), só quando aplicável. */
  nextAttemptAt: string | null
  /** Horário de aceitação pelo provedor (ISO). */
  acceptedAt: string | null
  /** Motivo compreensível, ou null. */
  reason: string | null
  /** Aviso extra (ex.: resultado desconhecido). */
  note: string | null
  /** true = alerta sem AlertDelivery (fluxo anterior). */
  legacy: boolean
  /** Ainda pode mudar sozinho (PENDING/PROCESSING): a tela pode se atualizar. */
  active: boolean
}

const REASONS: Record<string, string> = {
  HTTP_429: 'Provider rate limit',
  HTTP_503: 'Provider temporarily unavailable',
  HTTP_500: 'Provider internal error',
  HTTP_502: 'Provider temporarily unavailable',
  HTTP_504: 'Provider timed out',
  HTTP_401: 'Provider rejected the credentials',
  HTTP_403: 'Provider refused the request',
  HTTP_404: 'Notification destination not found',
  NOT_CONFIGURED: 'Notification channel is not configured',
  CHANNEL_NOT_CONFIGURED: 'Notification channel is not configured',
  OUTCOME_UNKNOWN: 'Delivery could not be confirmed',
  INFRA_EXHAUSTED: 'Delivery infrastructure unavailable',
  ENQUEUE_FAILED: 'Delivery infrastructure unavailable',
  CLAIM_EXPIRED: 'Delivery infrastructure unavailable',
  LEASE_TOO_SHORT: 'Delivery infrastructure unavailable',
  ENDPOINT_DELETED: 'The monitor was removed',
  TIMEOUT: 'Provider did not answer in time',
  EMAIL_DEADLINE: 'Delivery could not be confirmed',
  DNS_FAILED: 'Provider address could not be resolved',
  CONNECT_FAILED: 'Could not connect to the provider',
  TLS_FAILED: 'Secure connection to the provider failed',
  DESTINATION_BLOCKED: 'Destination is not allowed',
  WEBHOOK_NOT_ALLOWED: 'Notification destination is not allowed',
  TELEGRAM_NOT_OK: 'Provider rejected the message',
  TELEGRAM_RESPONSE_INVALID: 'Delivery could not be confirmed',
  SMTP_AUTH: 'Email server rejected the credentials',
  SMTP_ENVELOPE: 'Email addresses were rejected',
  SMTP_REJECTED: 'Email server rejected the message',
  SMTP_CONNECT: 'Could not connect to the email server',
  SMTP_NETWORK: 'Network error talking to the email server',
  SMTP_NETWORK_UNKNOWN: 'Delivery could not be confirmed',
  HTTP_UNEXPECTED: 'Provider answered unexpectedly',
  INTERNAL_ERROR: 'Unexpected delivery error',
}

const UNCONFIRMED = new Set(['OUTCOME_UNKNOWN', 'EMAIL_DEADLINE', 'TELEGRAM_RESPONSE_INVALID', 'SMTP_NETWORK_UNKNOWN'])
const NOT_CONFIGURED = new Set(['NOT_CONFIGURED', 'CHANNEL_NOT_CONFIGURED'])

/** Texto controlado para um código interno. Desconhecido => texto genérico (nunca o texto bruto de ninguém). */
export function describeReason(code: string | null, httpStatus?: number | null): string | null {
  if (!code) return null
  if (REASONS[code]) return REASONS[code]

  const http = /^HTTP_([1-5]\d\d)$/.exec(code)

  if (http) return `Provider returned HTTP ${http[1]}`

  const smtp = /^SMTP_([45]\d\d)$/.exec(code)

  if (smtp) return `Email server answered ${smtp[1]}`

  return httpStatus ? `Provider returned HTTP ${httpStatus}` : 'Unrecognized delivery problem'
}

const attemptsText = (d: DeliveryView) => (d.attempts > 0 ? `Attempt ${d.attempts} of ${d.maxAttempts}` : null)

export function presentAlert(alert: AlertView): DeliveryPresentation {
  const d = alert.delivery ?? null

  if (!d) {
    // Registro anterior à entrega durável (ou criado no modo inline): só se conhece Alert.sent/sentAt.
    return alert.sent
      ? { label: 'Delivered', tone: 'up', summary: 'Accepted by the provider (recorded before durable delivery).', attempts: null, nextAttemptAt: null, acceptedAt: alert.sentAt ?? null, reason: null, note: null, legacy: true, active: false }
      : { label: 'Not confirmed', tone: 'neutral', summary: 'Delivery was not confirmed. No automatic retry is scheduled for this record.', attempts: null, nextAttemptAt: null, acceptedAt: null, reason: null, note: null, legacy: true, active: false }
  }

  const reason = describeReason(d.lastErrorCode, d.lastHttpStatus)
  const unconfirmed = d.lastErrorCode !== null && UNCONFIRMED.has(d.lastErrorCode)
  const base = { attempts: attemptsText(d), nextAttemptAt: null, acceptedAt: null, reason, note: null as string | null, legacy: false, active: false }

  switch (d.status) {
    case 'PENDING':
      return d.attempts > 0
        ? {
            ...base,
            label: 'Retry scheduled',
            tone: 'retry',
            summary: 'The previous attempt did not complete; another attempt is scheduled.',
            nextAttemptAt: d.nextAttemptAt,
            note: unconfirmed ? 'The previous attempt could not be confirmed, so the message may still arrive (a duplicate is possible).' : null,
            active: true,
          }
        : { ...base, label: 'Pending', tone: 'pending', summary: 'Waiting to be delivered.', nextAttemptAt: d.nextAttemptAt, active: true }
    case 'PROCESSING':
      return { ...base, label: 'Processing', tone: 'pending', summary: 'Being handled by the delivery worker.', active: true }
    case 'SENT':
      return { ...base, label: 'Delivered', tone: 'up', summary: 'Accepted by the provider. This does not confirm the message was read.', acceptedAt: d.sentAt, reason: null }
    case 'FAILED':
      return {
        ...base,
        label: 'Failed',
        tone: 'down',
        summary: unconfirmed ? 'Delivery could not be confirmed and no attempts remain.' : 'Delivery failed and will not be retried.',
        note: unconfirmed ? 'The provider may have received the message.' : null,
      }
    case 'SKIPPED':
      return d.lastErrorCode !== null && NOT_CONFIGURED.has(d.lastErrorCode)
        ? { ...base, label: 'Not configured', tone: 'neutral', summary: 'Nothing was sent: the notification channel is not configured.' }
        : { ...base, label: 'Not sent', tone: 'neutral', summary: 'Nothing was sent for this alert.' }
    case 'CANCELLED':
      return { ...base, label: 'Cancelled', tone: 'neutral', summary: 'Delivery was cancelled before it started.' }
    default:
      // Estado que esta versão da tela não conhece: nunca fingir sucesso.
      return { ...base, label: 'Unknown state', tone: 'neutral', summary: 'The delivery state is not recognized by this version of the interface.', reason: null }
  }
}

/** Alguma entrega ainda pode mudar sozinha? (decide se vale atualizar a tela periodicamente) */
export const hasActiveDelivery = (alerts: AlertView[]): boolean => alerts.some((alert) => presentAlert(alert).active)
