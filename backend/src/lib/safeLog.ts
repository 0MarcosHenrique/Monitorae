import { isAxiosError } from 'axios'
import { OutboundHttpError } from '../security/outboundHttp'

/**
 * Sanitização centralizada de logs.
 *
 * Regra: nunca registrar objetos de erro, `error.message`, configs de requisição,
 * headers nem URLs completas. Só campos explicitamente permitidos e validados.
 */

const SAFE_CODE = /^[A-Z][A-Z0-9_]{1,39}$/
const SAFE_NAME = /^[A-Za-z][A-Za-z0-9]{0,59}$/

export type SafeErrorInfo = {
  errorType: string
  category: 'timeout' | 'network' | 'http_response' | 'database' | 'internal'
  code?: string
  httpStatus?: number
}

const safeCode = (value: unknown) => {
  return typeof value === 'string' && SAFE_CODE.test(value) ? value : undefined
}

const safeName = (value: unknown) => {
  return typeof value === 'string' && SAFE_NAME.test(value) ? value : undefined
}

/** Webhook de alerta respondeu com status fora de 2xx (só o status é guardado). */
export class WebhookResponseError extends Error {
  /** `retryAfterSec`: espera sugerida pelo provedor, já validada e limitada (nunca o header cru). */
  constructor(readonly httpStatus: number, readonly retryAfterSec?: number) {
    super('Webhook responded with an error status')
    this.name = 'WebhookResponseError'
  }
}

/** Destino de alerta mal configurado ou fora da política do canal (nada da configuração entra na mensagem). */
export class WebhookConfigError extends Error {
  constructor() {
    super('Alert destination is not allowed')
    this.name = 'WebhookConfigError'
  }
}

export const describeError = (error: unknown): SafeErrorInfo => {
  if (error instanceof OutboundHttpError) {
    return { errorType: 'OutboundHttpError', category: error.code === 'TIMEOUT' ? 'timeout' : 'network', code: error.code }
  }

  if (error instanceof WebhookResponseError) {
    return { errorType: 'WebhookResponseError', category: 'http_response', httpStatus: error.httpStatus }
  }

  if (error instanceof WebhookConfigError) {
    return { errorType: 'WebhookConfigError', category: 'internal', code: 'WEBHOOK_NOT_ALLOWED' }
  }

  if (error instanceof Error && error.name === 'EmailDeliveryTimeoutError') {
    return { errorType: 'EmailDeliveryTimeoutError', category: 'timeout', code: 'EMAIL_DEADLINE' }
  }

  if (isAxiosError(error)) {
    const code = safeCode(error.code)
    const httpStatus = typeof error.response?.status === 'number' ? error.response.status : undefined
    const isTimeout = error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT'

    return {
      errorType: 'AxiosError',
      category: isTimeout ? 'timeout' : error.response ? 'http_response' : 'network',
      code,
      httpStatus,
    }
  }

  if (error && typeof error === 'object') {
    const candidate = error as { name?: unknown; code?: unknown }
    const errorType = safeName(candidate.name) || 'Error'

    return {
      errorType,
      category: errorType.startsWith('Prisma') ? 'database' : 'internal',
      code: safeCode(candidate.code),
    }
  }

  return { errorType: 'NonError', category: 'internal' }
}

/** Devolve apenas `protocolo//host[:porta]`, sem credenciais, caminho nem query. */
export const safeUrlLabel = (value: string) => {
  try {
    const url = new URL(value)

    return `${url.protocol}//${url.host}`
  } catch {
    return '[invalid-url]'
  }
}

type SafeContext = Record<string, string | number | boolean | undefined>

/** `context` deve conter apenas valores não sensíveis (ids internos, nome do canal...). */
export const logSafeError = (scope: string, error: unknown, context: SafeContext = {}) => {
  console.error(`[${scope}]`, { ...context, ...describeError(error) })
}

/** Opções de redaction do logger do Fastify (pino): headers sensíveis nunca saem em claro. */
export const loggerRedactOptions = {
  paths: [
    'req.headers.authorization',
    'req.headers.cookie',
    'req.headers["x-csrf-token"]',
    'req.headers["x-auth-context"]',
    'res.headers["set-cookie"]',
  ],
  censor: '[REDACTED]',
}
