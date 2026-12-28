import { createHash } from 'node:crypto'
import { OutboundHttpError } from '../security/outboundHttp'
import { sanitizeAlertText } from './alertMessages'

/**
 * Resultado ESTRUTURADO de uma tentativa de entrega (01C.12B-2). Contém só dados seguros: o tipo, um código fixo
 * (`[A-Z0-9_]{1,64}`, o mesmo formato aceito por AlertDelivery.lastErrorCode) e, para HTTP, o status. Nunca guarda
 * mensagem de erro, URL, token, credencial SMTP nem corpo de resposta.
 *
 *  - ACCEPTED       o provedor aceitou (HTTP 2xx / SMTP 2xx).
 *  - TRANSIENT      não aceitou e há evidência de que NADA foi entregue (ou o provedor pediu para tentar de novo): vale retry.
 *  - PERMANENT      o provedor ou a política recusaram de forma que repetir não ajuda.
 *  - NOT_CONFIGURED o canal não está configurado: nada foi tentado.
 *  - UNKNOWN        a mensagem PODE ter sido entregue (timeout/queda depois do envio): nunca é prova de falha nem de sucesso.
 *                   Reenviar pode duplicar; quem decide é o chamador (semântica at-least-once).
 */
export type DeliveryOutcome =
  | { kind: 'ACCEPTED'; httpStatus?: number }
  | { kind: 'TRANSIENT'; code: string; httpStatus?: number; retryAfterSec?: number }
  | { kind: 'PERMANENT'; code: string; httpStatus?: number }
  | { kind: 'NOT_CONFIGURED'; code: 'NOT_CONFIGURED' }
  | { kind: 'UNKNOWN'; code: string }

export const ACCEPTED = (httpStatus?: number): DeliveryOutcome => (httpStatus === undefined ? { kind: 'ACCEPTED' } : { kind: 'ACCEPTED', httpStatus })
export const NOT_CONFIGURED: DeliveryOutcome = { kind: 'NOT_CONFIGURED', code: 'NOT_CONFIGURED' }

/** Compatível com o retorno booleano antigo: só `true` quando o provedor aceitou. */
export const isAccepted = (outcome: DeliveryOutcome): boolean => outcome.kind === 'ACCEPTED'

// ----------------------------------------------------------------------------------------------------------------------
// Classificação
// ----------------------------------------------------------------------------------------------------------------------

/** Erro de resposta HTTP do provedor. 2xx é tratado antes (não chega aqui). */
export const classifyHttpStatus = (status: number, retryAfterSec?: number): DeliveryOutcome => {
  const code = `HTTP_${status}`

  if (status >= 200 && status < 300) return ACCEPTED(status)
  if (status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599)) return { kind: 'TRANSIENT', code, httpStatus: status, ...(retryAfterSec === undefined ? {} : { retryAfterSec }) }
  // 400, 401, 403, 404, 410 e os demais 4xx (a requisição em si é o problema); 3xx: redirects nunca são seguidos (config errada).
  if (status >= 300 && status < 500) return { kind: 'PERMANENT', code, httpStatus: status }

  return { kind: 'UNKNOWN', code: 'HTTP_UNEXPECTED' }
}

const OUTBOUND: Record<string, DeliveryOutcome['kind']> = {
  // A requisição NÃO saiu: nada pode ter sido entregue.
  DNS_FAILED: 'TRANSIENT',
  CONNECT_FAILED: 'TRANSIENT',
  TLS_FAILED: 'TRANSIENT',
  // Política/configuração: repetir não muda o resultado.
  INVALID_REQUEST: 'PERMANENT',
  HEADER_NOT_ALLOWED: 'PERMANENT',
  DESTINATION_BLOCKED: 'PERMANENT',
  DNS_BLOCKED: 'PERMANENT',
  REMOTE_ADDRESS_MISMATCH: 'PERMANENT',
  TOO_MANY_REDIRECTS: 'PERMANENT',
  REDIRECT_LOOP: 'PERMANENT',
  REDIRECT_BLOCKED: 'PERMANENT',
  REDIRECT_DOWNGRADE: 'PERMANENT',
  REDIRECT_BODY_BLOCKED: 'PERMANENT',
  // TIMEOUT/ABORTED e falhas ao ler a resposta acontecem possivelmente DEPOIS do envio: resultado desconhecido.
}

const safeCode = (value: unknown, fallback: string): string => (typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(value) ? value : fallback)

const classifyOutbound = (error: OutboundHttpError): DeliveryOutcome => {
  const code = safeCode(error.code, 'OUTBOUND_ERROR')
  const kind = OUTBOUND[error.code] ?? 'UNKNOWN'

  return kind === 'UNKNOWN' ? { kind, code } : ({ kind, code } as DeliveryOutcome)
}

/**
 * Evidência colocada pelo notificador no erro do nodemailer: o comando DATA (ou o corpo) já tinha começado a ser enviado?
 * O nodemailer reporta qualquer queda de conexão como ECONNECTION/CONN, sem dizer em que fase ela ocorreu.
 */
export const SMTP_DATA_STARTED = Symbol.for('monitorae.smtp.dataStarted')

/** Comandos SMTP que acontecem ANTES de o conteúdo da mensagem ser transmitido. */
const SMTP_BEFORE_DATA = /^(EHLO|HELO|STARTTLS|AUTH\b.*|MAIL FROM|RCPT TO)$/i

type SmtpLikeError = { code?: unknown; responseCode?: unknown; command?: unknown }

const classifySmtp = (error: SmtpLikeError): DeliveryOutcome | null => {
  const response = typeof error.responseCode === 'number' ? error.responseCode : undefined

  // O servidor respondeu: 4xx = tente depois (nada aceito); 5xx = recusa definitiva.
  if (response !== undefined && response >= 400 && response < 500) return { kind: 'TRANSIENT', code: `SMTP_${response}` }
  if (response !== undefined && response >= 500 && response < 600) return { kind: 'PERMANENT', code: `SMTP_${response}` }

  const code = typeof error.code === 'string' ? error.code : ''
  const evidence = (error as { [SMTP_DATA_STARTED]?: unknown })[SMTP_DATA_STARTED]
  // Com evidência, vale ela; sem evidência, o último comando conhecido; sem nenhuma das duas, assume-se que PODE ter sido entregue.
  const beforeData = typeof evidence === 'boolean' ? !evidence : typeof error.command === 'string' && SMTP_BEFORE_DATA.test(error.command)

  if (code === 'EAUTH') return { kind: 'PERMANENT', code: 'SMTP_AUTH' }
  if (code === 'EENVELOPE') return { kind: 'PERMANENT', code: 'SMTP_ENVELOPE' }
  if (code === 'EDNS') return { kind: 'TRANSIENT', code: 'DNS_FAILED' }
  // Conexão recusada/perdida e demais falhas de rede: antes do DATA nada foi entregue; depois, pode ter sido.
  if (['ECONNECTION', 'ENOTFOUND', 'ECONNREFUSED', 'EHOSTUNREACH', 'ETIMEDOUT', 'ESOCKET', 'ECONNRESET', 'EPIPE', 'ETLS'].includes(code)) {
    return beforeData ? { kind: 'TRANSIENT', code: code === 'ECONNECTION' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' ? 'SMTP_CONNECT' : 'SMTP_NETWORK' } : { kind: 'UNKNOWN', code: 'SMTP_NETWORK_UNKNOWN' }
  }

  return null
}

/** Classifica uma falha. Só olha tipos/códigos conhecidos: nunca copia `message`, URL nem corpo do erro. */
export const classifyError = (error: unknown, webhook: { isResponseError: (e: unknown) => { status: number; retryAfterSec?: number } | null; isConfigError: (e: unknown) => boolean }): DeliveryOutcome => {
  const response = webhook.isResponseError(error)

  if (response !== null) return classifyHttpStatus(response.status, response.retryAfterSec)
  if (webhook.isConfigError(error)) return { kind: 'PERMANENT', code: 'WEBHOOK_NOT_ALLOWED' }
  if (error instanceof OutboundHttpError) return classifyOutbound(error)
  if (error instanceof Error && error.name === 'EmailDeliveryTimeoutError') return { kind: 'UNKNOWN', code: 'EMAIL_DEADLINE' }

  if (error && typeof error === 'object') {
    const smtp = classifySmtp(error as SmtpLikeError)

    if (smtp) return smtp
  }

  return { kind: 'UNKNOWN', code: 'INTERNAL_ERROR' }
}

// ----------------------------------------------------------------------------------------------------------------------
// Identificadores e conteúdo (preparação; NÃO garantem exactly-once)
// ----------------------------------------------------------------------------------------------------------------------

const DELIVERY_ID = /^[A-Za-z0-9-]{8,64}$/

/** Referência curta e estável de uma entrega, para o conteúdo da notificação (ex.: `7F3A-9C21`). Derivada do id; não é segredo. */
export const deliveryRef = (deliveryId: string): string => {
  if (!DELIVERY_ID.test(deliveryId)) throw new Error('Invalid delivery id')

  const hex = createHash('sha256').update(`monitorae-delivery:${deliveryId}`).digest('hex').slice(0, 8).toUpperCase()

  return `${hex.slice(0, 4)}-${hex.slice(4)}`
}

/** Message-ID determinístico por entrega (o mesmo em todas as tentativas): permite ao destinatário/servidor reconhecer repetição. */
export const smtpMessageId = (deliveryId: string, fromAddress: string): string => {
  if (!DELIVERY_ID.test(deliveryId)) throw new Error('Invalid delivery id')

  // Aceita `a@dominio` ou `Nome <a@dominio>`; qualquer outra forma (espaços, quebras de linha, `>` solto) usa o domínio reservado.
  const address = /<([^<>\s]+)>\s*$/.exec(fromAddress)?.[1] ?? fromAddress.trim()
  const domain = /^[^\s<>@]+@([A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/.exec(address)?.[1].toLowerCase() ?? 'monitorae.invalid'

  return `<monitorae-delivery.${deliveryId}@${domain}>`
}

export const DELAY_MARKER_AFTER_MS = 2 * 60 * 1000

/** `earlierPending`: há uma entrega ANTERIOR do mesmo monitor e canal ainda não confirmada (pode chegar fora de ordem). */
export type DeliveryContext = { deliveryId: string; eventAt: Date; now?: Date; earlierPending?: boolean }

const utc = (date: Date): string => date.toISOString().replace(/\.\d{3}Z$/, 'Z')

/**
 * Rodapé do conteúdo: horário UTC do evento, referência da entrega e, se o envio ocorre mais de 2 minutos depois do
 * evento, o marcador de atraso. Sem URLs nem dados do usuário.
 */
export const deliveryFooter = ({ deliveryId, eventAt, now = new Date(), earlierPending }: DeliveryContext): string => {
  const lines = [`Evento: ${utc(eventAt)} UTC`, `Ref: ${deliveryRef(deliveryId)}`]
  const delayMs = now.getTime() - eventAt.getTime()

  if (delayMs > DELAY_MARKER_AFTER_MS) lines.push(`[ATRASO] enviado ${Math.round(delayMs / 60_000)} min depois do evento (${utc(now)} UTC)`)
  if (earlierPending) lines.push('[ANTERIOR PENDENTE] há um alerta anterior deste monitor ainda não confirmado')

  return lines.join('\n')
}

/** Mensagem + rodapé, com o limite aplicado à mensagem para o rodapé nunca ser cortado. */
export const buildDeliveryContent = (message: string, context: DeliveryContext, max: number): string => {
  const footer = deliveryFooter(context)

  return `${sanitizeAlertText(message, Math.max(0, max - footer.length - 2))}\n\n${footer}`
}
