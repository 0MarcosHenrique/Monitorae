import type { Prisma } from '@prisma/client'
import net from 'node:net'
import nodemailer from 'nodemailer'
import { prisma } from '../lib/prisma'
import { logSafeError, WebhookConfigError, WebhookResponseError } from '../lib/safeLog'
import { LIMITS } from '../security/limits'
import { outboundHttp } from '../security/outboundHttp'
import { MAX_ALERT_LENGTH, sanitizeAlertText } from './alertMessages'
import { ACCEPTED, buildDeliveryContent, classifyError, isAccepted, NOT_CONFIGURED, SMTP_DATA_STARTED, smtpMessageId, type DeliveryContext, type DeliveryOutcome } from './alertDeliveryOutcome'

export type { DeliveryOutcome } from './alertDeliveryOutcome'

export type AlertType = 'DOWN' | 'UP_AGAIN' | 'HIGH_LATENCY' | 'SSL_EXPIRING'
export type AlertChannel = 'EMAIL' | 'DISCORD' | 'TELEGRAM'

export type AlertInput = {
  endpointId: string
  type: AlertType
  message: string
}

export const getConfiguredChannels = (): AlertChannel[] => {
  const raw = process.env.ALERT_CHANNELS || ''

  return raw
    .split(',')
    .map((channel) => channel.trim().toUpperCase())
    .filter((channel): channel is AlertChannel =>
      ['EMAIL', 'DISCORD', 'TELEGRAM'].includes(channel),
    )
}

/** O operador configurou tudo o que o canal exige? (mesmas condições em que `sendXAlert` devolve `false` sem tentar enviar.) */
export const isChannelConfigured = (channel: AlertChannel): boolean => {
  const env = process.env

  if (channel === 'DISCORD') return Boolean(env.DISCORD_WEBHOOK_URL)
  if (channel === 'TELEGRAM') return Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID)

  return Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASS && env.ALERT_EMAIL_FROM && env.ALERT_EMAIL_TO)
}

/**
 * Webhooks (Discord e Telegram): política restritiva por canal e tráfego sempre pelo conector protegido (DNS e IP
 * validados, sem proxies nem variáveis de ambiente, sem seguir redirects, prazo total e limite de resposta). O destino
 * vem só da configuração do operador; a mensagem do usuário só entra no CORPO do POST, nunca na URL nem em headers.
 *
 *  - Discord: https, host discord.com/discordapp.com (e canary/ptb), caminho /api[/vN]/webhooks/<id>/<token>.
 *  - Telegram: host fixo api.telegram.org; o token e o chat id são validados por formato antes de montar a URL.
 *  - Qualquer destino fora disso é recusado sem conexão (WebhookConfigError, sem repetir o valor).
 */
const DISCORD_HOSTS = new Set(['discord.com', 'discordapp.com', 'canary.discord.com', 'ptb.discord.com'])
const DISCORD_PATH = /^\/api(\/v\d+)?\/webhooks\/\d{5,25}\/[A-Za-z0-9._-]{20,200}$/
const TELEGRAM_TOKEN = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,63})$/
const ALERT_LIMITS = { deadlineMs: 10_000, connectTimeoutMs: 5_000, maxRedirects: 0, maxResponseBytes: 64 * 1024, maxDecodedBytes: 64 * 1024 } as const

/**
 * Espera sugerida pelo provedor: `Retry-After` em segundos inteiros OU em HTTP-date (IMF-fixdate, "GMT"), ou `retry_after` do
 * corpo JSON (número). Só sai daqui um número FINITO entre 0 e 24 h (data no passado = 0); negativos, texto, formatos
 * estranhos e exageros são descartados. A política de retry aplica o teto de 1 hora (MAX_RETRY_AFTER_MS). `nowMs` é injetável.
 */
export const MAX_RETRY_AFTER_SEC = 24 * 60 * 60
const HTTP_DATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/

export const parseRetryAfter = (headerValue: unknown, bodyValue: unknown, nowMs: number = Date.now()): number | undefined => {
  const header = Array.isArray(headerValue) ? headerValue[0] : headerValue
  const trimmed = typeof header === 'string' ? header.trim() : ''
  let fromHeader: number | undefined

  if (/^\d{1,6}$/.test(trimmed)) fromHeader = Number(trimmed)
  else if (HTTP_DATE.test(trimmed)) {
    const at = Date.parse(trimmed)

    if (Number.isFinite(at)) fromHeader = Math.max(0, Math.ceil((at - nowMs) / 1000))
  }

  const fromBody = typeof bodyValue === 'number' && Number.isFinite(bodyValue) ? Math.ceil(bodyValue) : undefined
  const value = fromHeader ?? fromBody

  return value !== undefined && value >= 0 && value <= MAX_RETRY_AFTER_SEC ? value : undefined
}

const parseJsonObject = (body: unknown): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(Buffer.isBuffer(body) ? body.toString('utf8') : String(body ?? ''))

    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

type PostResult = { status: number; json: Record<string, unknown> | null }

const postJson = async (url: string, payload: unknown, signal?: AbortSignal): Promise<PostResult> => {
  const response = await outboundHttp.request({
    url,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
    followRedirects: false,
    limits: ALERT_LIMITS,
    onBodyLimit: 'truncate',
  })

  const json = parseJsonObject(response.body)

  if (response.status < 200 || response.status >= 300) {
    // Só um número validado e limitado sai daqui: nem headers completos nem o corpo da resposta são guardados.
    const parameters = json?.parameters as { retry_after?: unknown } | undefined

    throw new WebhookResponseError(response.status, parseRetryAfter(response.headers?.['retry-after'], json?.retry_after ?? parameters?.retry_after))
  }

  return { status: response.status, json }
}

export const resolveDiscordWebhook = (raw: string): string | null => {
  try {
    const url = new URL(raw)

    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return null

    return DISCORD_HOSTS.has(url.hostname) && DISCORD_PATH.test(url.pathname) ? url.href : null
  } catch {
    return null
  }
}

const sendDiscordAlert = async (message: string, signal?: AbortSignal, delivery?: DeliveryContext): Promise<DeliveryOutcome> => {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL

  if (!webhookUrl) {
    return NOT_CONFIGURED
  }

  const target = resolveDiscordWebhook(webhookUrl)

  if (!target) {
    throw new WebhookConfigError()
  }

  // allowed_mentions vazio: o nome de um monitor (texto do usuário) não pode disparar @everyone/@here nem menções.
  const content = delivery ? buildDeliveryContent(message, delivery, 1900) : sanitizeAlertText(message, 1900)

  return ACCEPTED((await postJson(target, { content, allowed_mentions: { parse: [] } }, signal)).status)
}

const sendTelegramAlert = async (message: string, signal?: AbortSignal, delivery?: DeliveryContext): Promise<DeliveryOutcome> => {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID

  if (!token || !chatId) {
    return NOT_CONFIGURED
  }

  if (!TELEGRAM_TOKEN.test(token) || !TELEGRAM_CHAT.test(chatId)) {
    throw new WebhookConfigError()
  }

  const text = delivery ? buildDeliveryContent(message, delivery, 4000) : sanitizeAlertText(message, 4000)

  const { status, json } = await postJson(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chatId, text }, signal)

  // ARC-08: o Telegram responde 200 com `{"ok": true, ...}`; só isso é aceitação. `ok: false` é recusa semântica; um corpo
  // que não é JSON (ou sem `ok`) não prova nada: o resultado é desconhecido, nunca sucesso.
  if (json?.ok === true) return ACCEPTED(status)
  if (json?.ok === false) return { kind: 'PERMANENT', code: 'TELEGRAM_NOT_OK', httpStatus: status }

  return { kind: 'UNKNOWN', code: 'TELEGRAM_RESPONSE_INVALID' }
}

/** Falha de entrega por prazo (sem host, usuário nem texto do servidor). */
export class EmailDeliveryTimeoutError extends Error {
  constructor() {
    super('Email delivery deadline exceeded')
    this.name = 'EmailDeliveryTimeoutError'
  }
}

/**
 * Aguarda `work` por no máximo `ms` (ou até `signal` abortar). O nodemailer não é cancelável: quando o prazo vence, a
 * promessa dele é ignorada e o socket é encerrado pelo timeout de inatividade (`smtpSocketTimeoutMs`), então nenhum
 * recurso fica preso além de alguns segundos depois do prazo.
 */
export const withDeadline = <T>(work: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => finish(() => reject(new EmailDeliveryTimeoutError())), ms)
    const onAbort = () => finish(() => reject(new EmailDeliveryTimeoutError()))
    const finish = (settle: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      settle()
    }

    if (signal?.aborted) return onAbort()

    signal?.addEventListener('abort', onAbort, { once: true })
    work.then((value) => finish(() => resolve(value)), (error) => finish(() => reject(error)))
  })

const sendEmailAlert = async (message: string, signal?: AbortSignal, delivery?: DeliveryContext): Promise<DeliveryOutcome> => {
  const host = process.env.SMTP_HOST
  const port = Number(process.env.SMTP_PORT || 587)
  const user = process.env.SMTP_USER
  const pass = process.env.SMTP_PASS
  const from = process.env.ALERT_EMAIL_FROM
  const to = process.env.ALERT_EMAIL_TO

  if (!host || !user || !pass || !from || !to) {
    return NOT_CONFIGURED
  }

  const phase = { dataStarted: false }
  // ARC-07: o socket é NOSSO (ainda sem conexão; o nodemailer o conecta e, no STARTTLS, o promove a TLS por cima dele). Assim o
  // prazo/abort DESTRÓI a conexão de verdade em vez de só ignorar a Promise. Na porta 465 (TLS implícito) o nodemailer cria o
  // próprio socket TLS e não há como alcançá-lo: lá o encerramento depende dos prazos de conexão/greeting/socket.
  const socket = port === 465 ? undefined : new net.Socket()
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    ...(socket ? { socket } : {}),
    auth: {
      user,
      pass,
    },
    // Sem estes prazos o nodemailer espera até 2 min (conexão) e 10 min (socket) e prende o slot do worker.
    connectionTimeout: LIMITS.smtpConnectionTimeoutMs,
    greetingTimeout: LIMITS.smtpGreetingTimeoutMs,
    socketTimeout: LIMITS.smtpSocketTimeoutMs,
    dnsTimeout: LIMITS.smtpConnectionTimeoutMs,
    // Só observa em que fase a conexão estava (o conteúdo dos eventos é ignorado e nada é registrado): é a evidência de que
    // um erro ocorreu antes de qualquer dado da mensagem ser transmitido.
    debug: true,
    logger: {
      level: () => undefined,
      trace: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      fatal: () => undefined,
      debug: (entry: unknown, message: unknown) => {
        const tnx = (entry as { tnx?: unknown } | null)?.tnx

        if (tnx === 'message' || (tnx === 'client' && message === 'DATA')) phase.dataStarted = true
      },
    },
  })

  try {
    const info: unknown = await withDeadline(
      transporter.sendMail({
        from,
        to,
        subject: 'Monitorae alert',
        text: delivery ? buildDeliveryContent(message, delivery, MAX_ALERT_LENGTH) : sanitizeAlertText(message),
        // Message-ID determinístico por entrega (o mesmo em toda tentativa). Ajuda a reconhecer repetição; NÃO garante exactly-once.
        ...(delivery ? { messageId: smtpMessageId(delivery.deliveryId, from) } : {}),
      }),
      LIMITS.smtpDeliveryDeadlineMs,
      signal,
    )
    const accepted = (info as { accepted?: unknown } | undefined)?.accepted

    // O nodemailer só resolve com resposta SMTP 2xx; se (raro) devolver a lista e nenhum destinatário foi aceito, é recusa.
    if (Array.isArray(accepted) && accepted.length === 0) return { kind: 'PERMANENT', code: 'SMTP_REJECTED' }

    return ACCEPTED()
  } catch (error) {
    // O prazo geral (withDeadline) NÃO vira evidência de "nada entregue": o provedor pode ter recebido o corpo antes de a
    // conexão ser destruída, então o resultado continua UNKNOWN. Destruir o socket impede que o envio continue em segundo plano
    // (e que uma resposta tardia vire aceitação silenciosa), mas não desfaz uma mensagem que o provedor já recebeu.
    if (error && typeof error === 'object' && !(error instanceof EmailDeliveryTimeoutError)) (error as Record<symbol, unknown>)[SMTP_DATA_STARTED] = phase.dataStarted

    socket?.destroy()

    throw error
  } finally {
    transporter.close()
  }
}

const sendAlert = async (channel: AlertChannel, message: string, signal?: AbortSignal, delivery?: DeliveryContext): Promise<DeliveryOutcome> => {
  if (channel === 'DISCORD') {
    return sendDiscordAlert(message, signal, delivery)
  }

  if (channel === 'TELEGRAM') {
    return sendTelegramAlert(message, signal, delivery)
  }

  return sendEmailAlert(message, signal, delivery)
}

const webhookErrors = {
  isResponseError: (error: unknown) => (error instanceof WebhookResponseError ? { status: error.httpStatus, retryAfterSec: error.retryAfterSec } : null),
  isConfigError: (error: unknown) => error instanceof WebhookConfigError,
}

export type AttemptOptions = { signal?: AbortSignal; delivery?: DeliveryContext }

/**
 * Uma tentativa de entrega com resultado ESTRUTURADO (ACCEPTED / TRANSIENT / PERMANENT / NOT_CONFIGURED / UNKNOWN).
 * Nunca lança. Falhas são registradas apenas com dados seguros (canal, categoria, código e status HTTP): o erro do axios
 * carrega a URL do webhook/bot (com token) e os headers, e nunca deve ir para o log nem para o resultado.
 *
 * Sem `delivery` o conteúdo é exatamente o do envio inline atual. Com `delivery` (uso futuro do dispatcher) o conteúdo ganha
 * o rodapé (horário UTC, referência curta, marcador de atraso) e o e-mail recebe um Message-ID determinístico.
 */
export const attemptDelivery = async (channel: AlertChannel, message: string, { signal, delivery }: AttemptOptions = {}): Promise<DeliveryOutcome> => {
  try {
    return await sendAlert(channel, message, signal, delivery)
  } catch (error) {
    logSafeError('ALERT', error, { channel })

    return classifyError(error, webhookErrors)
  }
}

/** Adaptador do contrato antigo (booleano): `true` somente quando o provedor aceitou. Mesmo comportamento de antes. */
export const deliverAlert = async (channel: AlertChannel, message: string, signal?: AbortSignal): Promise<boolean> => isAccepted(await attemptDelivery(channel, message, { signal }))

type AlertWriter = Pick<Prisma.TransactionClient, 'alert'>
export type AlertIntent = { id: string; channel: AlertChannel; message: string }

/**
 * Registra a INTENÇÃO de alerta (linha `Alert` com sent=false) usando o cliente recebido, normalmente a transação que
 * também grava o status e o incidente: ou tudo é gravado, ou nada. A linha é o registro durável; a entrega externa é um
 * passo separado (`deliverAlertIntents`), sempre FORA da transação.
 */
export const createAlertIntents = async (db: AlertWriter, { endpointId, type, message }: AlertInput): Promise<AlertIntent[]> => {
  const configuredChannels = getConfiguredChannels()
  const channels = configuredChannels.length > 0 ? configuredChannels : ['EMAIL' as AlertChannel]
  const intents: AlertIntent[] = []

  for (const channel of channels) {
    const alert = await db.alert.create({ data: { endpointId, type, channel, message } })

    intents.push({ id: alert.id, channel, message })
  }

  return intents
}

/**
 * Entrega as intenções já gravadas. Falha de entrega (Discord, Telegram, SMTP) nunca desfaz nada nem propaga erro: a
 * linha continua com sent=false. Falhar ao MARCAR como enviado também é só registrado (a mensagem já saiu).
 */
export const deliverAlertIntents = async (intents: AlertIntent[], signal?: AbortSignal) => {
  for (const intent of intents) {
    if (signal?.aborted) {
      return
    }

    const sent = await deliverAlert(intent.channel, intent.message, signal)

    if (sent) {
      try {
        await prisma.alert.update({ where: { id: intent.id }, data: { sent: true, sentAt: new Date() } })
      } catch (error) {
        logSafeError('ALERT', error, { channel: intent.channel, stage: 'mark-sent' })
      }
    }
  }
}

/** Grava e entrega em sequência (sem transação externa). Mantido para usos simples e testes. */
export const createAndDispatchAlerts = async (input: AlertInput, signal?: AbortSignal) => {
  await deliverAlertIntents(await createAlertIntents(prisma, input), signal)
}
