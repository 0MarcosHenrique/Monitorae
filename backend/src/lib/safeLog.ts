import { isAxiosError } from 'axios'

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

export const describeError = (error: unknown): SafeErrorInfo => {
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
