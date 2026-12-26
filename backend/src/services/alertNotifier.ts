import nodemailer from 'nodemailer'
import { prisma } from '../lib/prisma'
import { logSafeError, WebhookConfigError, WebhookResponseError } from '../lib/safeLog'
import { outboundHttp } from '../security/outboundHttp'
import { sanitizeAlertText } from './alertMessages'

type AlertType = 'DOWN' | 'UP_AGAIN' | 'HIGH_LATENCY' | 'SSL_EXPIRING'
type AlertChannel = 'EMAIL' | 'DISCORD' | 'TELEGRAM'

type AlertInput = {
  endpointId: string
  type: AlertType
  message: string
}

const getConfiguredChannels = (): AlertChannel[] => {
  const raw = process.env.ALERT_CHANNELS || ''

  return raw
    .split(',')
    .map((channel) => channel.trim().toUpperCase())
    .filter((channel): channel is AlertChannel =>
      ['EMAIL', 'DISCORD', 'TELEGRAM'].includes(channel),
    )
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

const postJson = async (url: string, payload: unknown) => {
  const response = await outboundHttp.request({
    url,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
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

const sendDiscordAlert = async (message: string) => {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL

  if (!webhookUrl) {
    return false
  }

  const target = resolveDiscordWebhook(webhookUrl)

  if (!target) {
    throw new WebhookConfigError()
  }

  // allowed_mentions vazio: o nome de um monitor (texto do usuário) não pode disparar @everyone/@here nem menções.
  await postJson(target, { content: sanitizeAlertText(message, 1900), allowed_mentions: { parse: [] } })

  return true
}

const sendTelegramAlert = async (message: string) => {
  const token = process.env.TELEGRAM_BOT_TOKEN
  const chatId = process.env.TELEGRAM_CHAT_ID

  if (!token || !chatId) {
    return false
  }

  if (!TELEGRAM_TOKEN.test(token) || !TELEGRAM_CHAT.test(chatId)) {
    throw new WebhookConfigError()
  }

  await postJson(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chatId, text: sanitizeAlertText(message, 4000) })

  return true
}

const sendEmailAlert = async (message: string) => {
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
  })

  await transporter.sendMail({
    from,
    to,
    subject: 'Monitorae alert',
    text: sanitizeAlertText(message),
  })

  return true
}

const sendAlert = async (channel: AlertChannel, message: string) => {
  if (channel === 'DISCORD') {
    return sendDiscordAlert(message)
  }

  if (channel === 'TELEGRAM') {
    return sendTelegramAlert(message)
  }

  return sendEmailAlert(message)
}

/**
 * Envia o alerta por um canal. Falhas são registradas apenas com dados seguros
 * (canal, categoria, código e status HTTP): o erro do axios carrega a URL do
 * webhook/bot (com token) e os headers, e nunca deve ir para o log.
 */
export const deliverAlert = async (channel: AlertChannel, message: string): Promise<boolean> => {
  try {
    return await sendAlert(channel, message)
  } catch (error) {
    logSafeError('ALERT', error, { channel })
    return false
  }
}

export const createAndDispatchAlerts = async ({ endpointId, type, message }: AlertInput) => {
  const configuredChannels = getConfiguredChannels()
  const channels = configuredChannels.length > 0 ? configuredChannels : ['EMAIL' as AlertChannel]

  for (const channel of channels) {
    const alert = await prisma.alert.create({
      data: {
        endpointId,
        type,
        channel,
        message,
      },
    })

    const sent = await deliverAlert(channel, message)

    if (sent) {
      try {
        await prisma.alert.update({
          where: { id: alert.id },
          data: {
            sent: true,
            sentAt: new Date(),
          },
        })
      } catch (error) {
        logSafeError('ALERT', error, { channel, stage: 'mark-sent' })
      }
    }
  }
}
