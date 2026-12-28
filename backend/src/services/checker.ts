import { performance } from 'perf_hooks'
import { LIMITS } from '../security/limits'
import { OutboundHttpError, outboundHttp, type OutboundErrorCode } from '../security/outboundHttp'

export interface CheckerResult {
  statusCode: number | null
  latency: number
  responseBody: string | null
  errorMessage: string | null
  isUp: boolean
}

export interface CheckerOptions {
  url: string
  method: string
  headers?: any
  body?: any
  timeout: number
  expectedStatus: number[]
  expectedBodyContains?: string
}

const RESPONSE_BODY_LIMIT = 1000

/**
 * Toda requisição do checker passa pelo conector protegido (`outboundHttp`): a política de destinos (SSRF) é aplicada
 * a CADA execução, inclusive para URLs salvas antes da proteção existir, e a cada redirect. Este módulo não importa
 * axios nem http: não há caminho de rede que contorne o conector. Os testes substituem `outboundHttp.request`
 * (mock.method); não existe opção, variável de ambiente nem parâmetro que libere redes privadas.
 */

const headerName = (headers: Record<string, string>, name: string) => Object.keys(headers).find((key) => key.toLowerCase() === name)

class InvalidCheckConfiguration extends Error {}

/** Headers do monitor → strings (o JSON do banco pode ter números/booleanos). Outros tipos invalidam o check. */
const prepareHeaders = (input: unknown): Record<string, string> => {
  const headers: Record<string, string> = {}

  if (input === undefined || input === null) {
    return headers
  }

  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidCheckConfiguration()
  }

  for (const [name, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string') headers[name] = value
    else if (typeof value === 'number' || typeof value === 'boolean') headers[name] = String(value)
    else throw new InvalidCheckConfiguration()
  }

  return headers
}

/**
 * Mantém o comportamento observado antes da troca (axios): objeto/array → JSON com Content-Type application/json;
 * string → enviada como está, com Content-Type application/x-www-form-urlencoded em POST/PUT/PATCH quando o usuário
 * não definiu um. GET/HEAD nunca levam corpo (o conector recusa; antes o axios enviava, o que não tem uso legítimo).
 */
const prepareBody = (method: string, body: unknown, headers: Record<string, string>): string | undefined => {
  if (body === undefined || body === null || method === 'GET' || method === 'HEAD') {
    return undefined
  }

  const hasContentType = headerName(headers, 'content-type') !== undefined

  if (typeof body === 'string') {
    if (!hasContentType && ['POST', 'PUT', 'PATCH'].includes(method)) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }

    return body
  }

  if (!hasContentType) {
    headers['Content-Type'] = 'application/json'
  }

  return JSON.stringify(body)
}

/**
 * Reproduz o `response.data` do axios: tenta JSON.parse silenciosamente em qualquer corpo texto; corpo vazio ou JSON
 * "falso" (0, false, null, "") vira null; objetos são reserializados (compactos); strings seguem como vieram.
 * Só os 1.000 primeiros caracteres são guardados.
 */
export const normalizeResponseBody = (raw: string): string | null => {
  if (raw === '') {
    return null
  }

  let data: unknown = raw

  try {
    data = JSON.parse(raw)
  } catch {
    data = raw
  }

  if (!data) {
    return null
  }

  return (typeof data === 'string' ? data : JSON.stringify(data)).substring(0, RESPONSE_BODY_LIMIT)
}

/** Mensagens fixas por classe de erro: nunca contêm URL, IP, porta, header ou texto de erro do socket. */
const errorMessageFor = (code: OutboundErrorCode, timeout: number): string => {
  switch (code) {
    case 'TIMEOUT':
      return `Timeout após ${timeout}ms`
    case 'DNS_FAILED':
      return 'DNS não resolveu'
    case 'CONNECT_FAILED':
      return 'Erro de conexão'
    case 'TLS_FAILED':
      return 'Falha na conexão segura (TLS)'
    case 'DESTINATION_BLOCKED':
    case 'DNS_BLOCKED':
    case 'REDIRECT_BLOCKED':
    case 'REMOTE_ADDRESS_MISMATCH':
      return 'Destino não permitido pela política de segurança'
    case 'TOO_MANY_REDIRECTS':
      return 'Redirecionamentos em excesso'
    case 'REDIRECT_LOOP':
    case 'REDIRECT_DOWNGRADE':
    case 'REDIRECT_BODY_BLOCKED':
      return 'Redirecionamento não permitido'
    case 'HEADER_NOT_ALLOWED':
      return 'Header não permitido na configuração do monitor'
    case 'INVALID_REQUEST':
      return 'Configuração da requisição inválida'
    case 'RESPONSE_TOO_LARGE':
    case 'DECODED_TOO_LARGE':
      return 'Resposta acima do limite permitido'
    case 'ABORTED':
      return 'Check cancelado'
    default:
      return 'Resposta inválida do servidor'
  }
}

export const runHealthCheck = async (options: CheckerOptions, signal?: AbortSignal): Promise<CheckerResult> => {
  const start = performance.now()
  let effectiveTimeout = options.timeout

  try {
    const method = String(options.method ?? 'GET').toUpperCase()
    const headers = prepareHeaders(options.headers)
    const body = prepareBody(method, options.body, headers)

    if (headerName(headers, 'accept') === undefined) {
      headers.Accept = 'application/json, text/plain, */*'
    }

    const hasTimeout = typeof options.timeout === 'number' && Number.isFinite(options.timeout) && options.timeout > 0
    // Teto de execução independente da API: monitores antigos com timeout enorme não ocupam o worker por mais que isso.
    effectiveTimeout = hasTimeout ? Math.min(options.timeout, LIMITS.maxTimeoutMs) : effectiveTimeout

    // `expectedBodyContains` e o `responseBody` guardado dependem do início do corpo, então o corpo é sempre lido, mas
    // dentro dos limites do conector; ao passar deles a leitura é cortada (truncate) em vez de reprovar o check, para
    // que uma página grande e saudável não vire DOWN só por tamanho.
    const response = await outboundHttp.request({
      url: options.url,
      method,
      headers,
      body,
      signal,
      limits: hasTimeout ? { deadlineMs: effectiveTimeout } : undefined,
      onBodyLimit: 'truncate',
    })
    const latency = performance.now() - start
    const responseBody = normalizeResponseBody(response.body.toString('utf8'))
    let isUp = options.expectedStatus.includes(response.status)
    let errorMessage: string | null = null

    if (isUp && options.expectedBodyContains) {
      if (!responseBody || !responseBody.includes(options.expectedBodyContains)) {
        isUp = false
        errorMessage = `Body da resposta não contém: "${options.expectedBodyContains}"${response.truncated ? ' (resposta truncada no limite de leitura)' : ''}`
      }
    }

    return { statusCode: response.status, latency, responseBody, errorMessage, isUp }
  } catch (error) {
    const latency = performance.now() - start
    let errorMessage = 'Erro interno ao realizar check'

    if (error instanceof OutboundHttpError) {
      errorMessage = errorMessageFor(error.code, effectiveTimeout)
    } else if (error instanceof InvalidCheckConfiguration) {
      errorMessage = errorMessageFor('INVALID_REQUEST', options.timeout)
    }

    return { statusCode: null, latency, responseBody: null, errorMessage, isUp: false }
  }
}
