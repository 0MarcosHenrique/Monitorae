import type { Prisma } from '@prisma/client'
import nodemailer from 'nodemailer'
import { prisma } from '../lib/prisma'
import { logSafeError, WebhookConfigError, WebhookResponseError } from '../lib/safeLog'
import { LIMITS } from '../security/limits'
import { outboundHttp } from '../security/outboundHttp'
import { sanitizeAlertText } from './alertMessages'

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

const postJson = async (url: string, payload: unknown, signal?: AbortSignal) => {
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

  if (response.status < 200 || response.status >= 300) {
    throw new WebhookResponseError(response.status)
  }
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

const sendDiscordAlert = async (message: string, signal?: AbortSignal) => {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL

  if (!webhookUrl) {
    return false
  }

  const target = resolveDiscordWebhook(webhookUrl)

  if (!target) {
    throw new WebhookConfigError()
  }

  // allowed_mentions vazio: o nome de um monitor (texto do usuário) não pode disparar @everyone/@here nem menções.
  await postJson(target, { content: sanitizeAlertText(message, 1900), allowed_mentions: { parse: [] } }, signal)

  return true
}

const sendTelegramAlert = async (message: string, signal?: AbortSignal) => {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID

  if (!token || !chatId) {
    return false
  }

  if (!TELEGRAM_TOKEN.test(token) || !TELEGRAM_CHAT.test(chatId)) {
    throw new WebhookConfigError()
  }

  await postJson(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chatId, text: sanitizeAlertText(message, 4000) }, signal)

  return true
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

const sendEmailAlert = async (message: string, signal?: AbortSignal) => {
  const host = process.env.SMTP_HOST
  const port = Number(process.env.SMTP_PORT || 587)
  const user = process.env.SMTP_USER
  const pass = process.env.SMTP_PASS
  const from = process.env.ALERT_EMAIL_FROM
  const to = process.env.ALERT_EMAIL_TO

  if (!host || !user || !pass || !from || !to) {
    return false
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: {
      user,
      pass,
    },
    // Sem estes prazos o nodemailer espera até 2 min (conexão) e 10 min (socket) e prende o slot do worker.
    connectionTimeout: LIMITS.smtpConnectionTimeoutMs,
    greetingTimeout: LIMITS.smtpGreetingTimeoutMs,
    socketTimeout: LIMITS.smtpSocketTimeoutMs,
    dnsTimeout: LIMITS.smtpConnectionTimeoutMs,
  })

  try {
    await withDeadline(
      transporter.sendMail({
        from,
        to,
        subject: 'Monitorae alert',
        text: sanitizeAlertText(message),
      }),
      LIMITS.smtpDeliveryDeadlineMs,
      signal,
    )
  } finally {
    transporter.close()
  }

  return true
}

const sendAlert = async (channel: AlertChannel, message: string, signal?: AbortSignal) => {
  if (channel === 'DISCORD') {
    return sendDiscordAlert(message, signal)
  }

  if (channel === 'TELEGRAM') {
    return sendTelegramAlert(message, signal)
  }

  return sendEmailAlert(message, signal)
}

/**
 * Envia o alerta por um canal. Falhas são registradas apenas com dados seguros
 * (canal, categoria, código e status HTTP): o erro do axios carrega a URL do
 * webhook/bot (com token) e os headers, e nunca deve ir para o log.
 */
export const deliverAlert = async (channel: AlertChannel, message: string, signal?: AbortSignal): Promise<boolean> => {
  try {
    return await sendAlert(channel, message, signal)
  } catch (error) {
    logSafeError('ALERT', error, { channel })
    return false
  }
}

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
