/**
 * Conector HTTP/HTTPS protegido contra SSRF (Security 01C.2).
 *
 * Isolado: nada no sistema importa este módulo ainda (checker.ts, workers e rotas continuam como estavam).
 *
 * Garantias (cada uma tem teste em tests/outboundHttp.test.ts):
 *  - toda URL (inicial e de cada redirect) passa por `validateDestinationUrl`;
 *  - o DNS é resolvido UMA vez por salto, por nós, e TODOS os endereços precisam ser públicos (tudo-ou-nada);
 *  - o socket é aberto direto no IP aprovado (o Node nunca resolve o nome), e o `remoteAddress` real é conferido
 *    ANTES de qualquer byte da requisição ou do handshake TLS sair;
 *  - Host/SNI/validação do certificado usam o hostname original, nunca o IP;
 *  - nenhuma conexão é reaproveitada (sem Agent, `Connection: close`, um socket por salto);
 *  - proxies e variáveis de ambiente são irrelevantes: nós mesmos criamos o socket (e este arquivo não lê process.env);
 *  - redirects são manuais, revalidados e limitados; downgrade https→http e protocolos não-HTTP são recusados;
 *  - ao mudar de ORIGEM (protocolo, hostname ou porta) num redirect, NENHUM header do usuário segue (só os do conector);
 *  - prazo TOTAL (DNS + conexão + TLS + redirects + leitura), limite de bytes na rede e depois de descomprimir;
 *  - erros são classes fixas e sanitizadas: nunca contêm IPs, portas, URL, headers ou mensagens do socket.
 *
 * Não existe configuração, variável de ambiente ou opção da requisição que libere redes privadas. Os testes usam
 * injeção de dependências (`createOutboundHttp`) com resolvedor e política de endereços falsos; nenhum código de
 * aplicação pode importar `createOutboundHttp` (há um teste que varre `src/`).
 */
import dns from 'node:dns'
import http from 'node:http'
import net from 'node:net'
import { PassThrough } from 'node:stream'
import tls from 'node:tls'
import zlib from 'node:zlib'
import {
  isApprovedRemoteAddress,
  validateDestinationUrl,
  validateResolvedAddresses,
  type DestinationAllowed,
  type ResolvedAddressesResult,
} from './destinationPolicy'
import { HEADER_NAME, HEADER_VALUE_FORBIDDEN, isForbiddenHeaderName } from './headerPolicy'

// ───────────────────────────── erros ─────────────────────────────

export type OutboundErrorCode =
  | 'INVALID_REQUEST'
  | 'HEADER_NOT_ALLOWED'
  | 'DESTINATION_BLOCKED'
  | 'DNS_FAILED'
  | 'DNS_BLOCKED'
  | 'CONNECT_FAILED'
  | 'REMOTE_ADDRESS_MISMATCH'
  | 'TLS_FAILED'
  | 'TIMEOUT'
  | 'ABORTED'
  | 'TOO_MANY_REDIRECTS'
  | 'REDIRECT_LOOP'
  | 'REDIRECT_BLOCKED'
  | 'REDIRECT_DOWNGRADE'
  | 'REDIRECT_BODY_BLOCKED'
  | 'HEADERS_TOO_LARGE'
  | 'RESPONSE_TOO_LARGE'
  | 'DECODED_TOO_LARGE'
  | 'UNSUPPORTED_ENCODING'
  | 'DECOMPRESSION_FAILED'
  | 'PROTOCOL_ERROR'

const MESSAGES: Record<OutboundErrorCode, string> = {
  INVALID_REQUEST: 'The request is not valid.',
  HEADER_NOT_ALLOWED: 'A request header is not allowed.',
  DESTINATION_BLOCKED: 'The destination is not allowed.',
  DNS_FAILED: 'The host name could not be resolved.',
  DNS_BLOCKED: 'The host name resolves to a destination that is not allowed.',
  CONNECT_FAILED: 'The connection failed.',
  REMOTE_ADDRESS_MISMATCH: 'The connection reached an unexpected destination.',
  TLS_FAILED: 'The secure connection could not be established.',
  TIMEOUT: 'The operation exceeded its time limit.',
  ABORTED: 'The operation was cancelled.',
  TOO_MANY_REDIRECTS: 'Too many redirects.',
  REDIRECT_LOOP: 'The redirects form a loop.',
  REDIRECT_BLOCKED: 'A redirect target is not allowed.',
  REDIRECT_DOWNGRADE: 'A redirect from HTTPS to HTTP is not allowed.',
  REDIRECT_BODY_BLOCKED: 'The request body cannot be forwarded to a different origin.',
  HEADERS_TOO_LARGE: 'The response headers are too large.',
  RESPONSE_TOO_LARGE: 'The response is too large.',
  DECODED_TOO_LARGE: 'The decompressed response is too large.',
  UNSUPPORTED_ENCODING: 'The response uses an unsupported content encoding.',
  DECOMPRESSION_FAILED: 'The response could not be decompressed.',
  PROTOCOL_ERROR: 'The server response is not valid.',
}

/** Erro sanitizado: só código e mensagem fixa (+ classe de política). Nunca guarda `cause`, URL, IP, porta ou header. */
export class OutboundHttpError extends Error {
  readonly code: OutboundErrorCode
  /** Código de rejeição da política de destinos, quando aplicável (ex.: NON_PUBLIC_ADDRESS). */
  readonly policyCode?: string
  /** Classe do bloqueio (ex.: loopback, private), nunca o endereço. */
  readonly reason?: string
  /** 0 = URL inicial; 1..n = redirects. */
  readonly hop?: number

  constructor(code: OutboundErrorCode, extra: { policyCode?: string; reason?: string; hop?: number; message?: string } = {}) {
    super(extra.message ?? MESSAGES[code])
    this.name = 'OutboundHttpError'
    this.code = code
    this.policyCode = extra.policyCode
    this.reason = extra.reason
    this.hop = extra.hop
  }

  toJSON() {
    return { name: this.name, code: this.code, message: this.message, policyCode: this.policyCode, reason: this.reason, hop: this.hop }
  }
}

// ───────────────────────────── limites ─────────────────────────────

export type OutboundLimits = {
  /** Prazo TOTAL (DNS + conexão + TLS + todos os redirects + leitura). */
  deadlineMs: number
  /** Prazo de cada tentativa de conexão TCP (dentro do prazo total). */
  connectTimeoutMs: number
  maxRedirects: number
  /** Bytes do corpo NA REDE (comprimido). */
  maxResponseBytes: number
  /** Bytes do corpo depois de descomprimir. */
  maxDecodedBytes: number
  /** Tamanho máximo da linha de status + headers da resposta. */
  maxHeaderBytes: number
  maxRequestBodyBytes: number
}

const KIB = 1024
const MIB = 1024 * KIB

/**
 * Valores iniciais (impacto em docs/ssrf-destination-policy.md): um health check legítimo devolve JSON/HTML de
 * poucos KB; 1 MiB cobre páginas grandes sem permitir exaustão de memória do worker.
 */
export const DEFAULT_OUTBOUND_LIMITS: Readonly<OutboundLimits> = Object.freeze({
  deadlineMs: 15_000,
  connectTimeoutMs: 5_000,
  maxRedirects: 3,
  maxResponseBytes: MIB,
  maxDecodedBytes: MIB,
  maxHeaderBytes: 16 * KIB,
  maxRequestBodyBytes: 256 * KIB,
})

/** Tetos absolutos: o chamador pode reduzir os limites, nunca ultrapassar isto. */
export const HARD_OUTBOUND_LIMITS: Readonly<OutboundLimits> = Object.freeze({
  deadlineMs: 120_000,
  connectTimeoutMs: 30_000,
  maxRedirects: 5,
  maxResponseBytes: 10 * MIB,
  maxDecodedBytes: 10 * MIB,
  maxHeaderBytes: 64 * KIB,
  maxRequestBodyBytes: MIB,
})

const MAX_ADDRESS_ATTEMPTS = 4

const resolveLimits = (overrides: Partial<OutboundLimits> | undefined): OutboundLimits => {
  const result = { ...DEFAULT_OUTBOUND_LIMITS }

  for (const key of Object.keys(result) as (keyof OutboundLimits)[]) {
    const value = overrides?.[key]

    if (value === undefined) continue

    if (typeof value !== 'number' || !Number.isFinite(value) || value < (key === 'maxRedirects' ? 0 : 1)) {
      throw new OutboundHttpError('INVALID_REQUEST')
    }

    result[key] = Math.min(Math.floor(value), HARD_OUTBOUND_LIMITS[key])
  }

  return result
}

// ───────────────────────────── tipos públicos ─────────────────────────────

export type OutboundRequest = {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string | Uint8Array
  /** Cancelamento externo (ex.: shutdown do worker). */
  signal?: AbortSignal
  limits?: Partial<OutboundLimits>
  /** Padrão true. Com false, uma resposta 3xx é devolvida como está (sem seguir). */
  followRedirects?: boolean
  /** Padrão true. Com false, a conexão é encerrada logo depois dos headers (checagem só de status). */
  readBody?: boolean
  /**
   * O que fazer quando o corpo passa dos limites: 'error' (padrão) recusa; 'truncate' para de ler, fecha a conexão e
   * devolve os primeiros bytes (`truncated: true`), útil para health checks que só precisam do status e do início.
   */
  onBodyLimit?: 'error' | 'truncate'
}

export type OutboundResponse = {
  status: number
  statusText: string
  headers: Record<string, string | string[]>
  body: Buffer
  /** URL final normalizada (pode conter query string: tratar como dado do usuário). */
  url: string
  redirects: number
  /** IP aprovado ao qual o socket da resposta final estava de fato conectado. */
  remoteAddress: string
  /** Bytes do corpo na rede / depois de descomprimir. */
  bytesOnWire: number
  bytesDecoded: number
  /** true se o corpo foi cortado no limite (somente com onBodyLimit: 'truncate'). */
  truncated: boolean
  durationMs: number
}

export type Resolver = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>
export type AddressPolicy = (addresses: readonly string[]) => ResolvedAddressesResult
export type Dialer = (address: string, port: number, options: { signal: AbortSignal; timeoutMs: number }) => Promise<net.Socket>

export type OutboundHttpDeps = {
  resolver: Resolver
  addressPolicy: AddressPolicy
  /** Padrão: socket TCP direto no IP, sem lookup. Substituível apenas em testes (simula conexão a outro endereço). */
  dialer?: Dialer
  /** Âncoras de confiança TLS extras, só para testes com certificados descartáveis. Nunca desliga a verificação. */
  tls?: { ca?: string | Buffer | (string | Buffer)[] }
}

export type OutboundHttp = {
  request: (request: OutboundRequest) => Promise<OutboundResponse>
}

// ───────────────────────────── headers ─────────────────────────────

const MAX_HEADER_COUNT = 50
const MAX_HEADER_VALUE = 8 * KIB
const METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

/**
 * Headers que o PRÓPRIO conector controla (nenhum valor vem do usuário). São os únicos que atravessam para outra origem
 * num redirect (SKY-01, 01C.10): `accept-encoding` é necessário para decodificar a resposta, e `user-agent`/`accept` são
 * constantes. O `Host`, o `Connection` e o `Content-Length` são montados por salto em `executeHop`.
 */
const connectorHeaders = (): Record<string, string> => ({
  'user-agent': 'Monitorae-HealthCheck/1.0',
  accept: '*/*',
  'accept-encoding': 'gzip, deflate, br',
})

const buildHeaders = (input: Record<string, string> | undefined): Record<string, string> => {
  const headers: Record<string, string> = {
    'user-agent': 'Monitorae-HealthCheck/1.0',
    accept: '*/*',
  }
  const entries = Object.entries(input ?? {})

  if (entries.length > MAX_HEADER_COUNT) throw new OutboundHttpError('INVALID_REQUEST')

  const seen = new Set<string>()

  for (const [rawName, value] of entries) {
    const name = rawName.toLowerCase()

    if (!HEADER_NAME.test(rawName) && !rawName.startsWith(':')) throw new OutboundHttpError('INVALID_REQUEST')

    if (isForbiddenHeaderName(name)) {
      throw new OutboundHttpError('HEADER_NOT_ALLOWED')
    }

    if (typeof value !== 'string' || value.length > MAX_HEADER_VALUE || HEADER_VALUE_FORBIDDEN.test(value) || seen.has(name)) {
      throw new OutboundHttpError('INVALID_REQUEST')
    }

    seen.add(name)
    headers[name] = value
  }

  headers['accept-encoding'] = 'gzip, deflate, br'

  return headers
}

const originOf = (destination: DestinationAllowed): string => `${destination.protocol}//${destination.hostname}:${destination.port}`

/** Mesma origem = mesmo protocolo, mesmo hostname e mesma porta (porta padrão explícita ou implícita é a mesma). */
export const isSameOrigin = (a: DestinationAllowed, b: DestinationAllowed): boolean => originOf(a) === originOf(b)

// ───────────────────────────── infraestrutura de rede ─────────────────────────────

const noop = () => undefined

/** Rejeita com o motivo do `signal` assim que ele for abortado (a promessa original continua, mas é ignorada). */
const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(noop)
      reject(signal.reason)
      return
    }

    const onAbort = () => reject(signal.reason)

    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })

/**
 * DNS de produção: c-ares (`dns.Resolver`), NÃO `getaddrinfo`. Motivos: (1) não usa o thread pool do libuv (4 threads,
 * compartilhado com fs, zlib e crypto/scrypt da autenticação), então consultas lentas não travam o resto do processo;
 * (2) cancelável (`cancel()` ao estourar o prazo), com timeout/tentativas próprios; (3) ignora o arquivo hosts e o
 * nsswitch local. Consulta A e AAAA; falha se NENHUMA família devolver endereços ou se qualquer família der resposta inconclusiva (timeout, SERVFAIL, REFUSED). Todas as respostas seguem para
 * a validação "tudo ou nada", então uma família quebrada nunca introduz um endereço não validado.
 */
export const createCaresResolver = (options: { timeoutMs?: number; tries?: number; servers?: string[] } = {}): Resolver =>
  async (hostname, signal) => {
    const resolver = new dns.promises.Resolver({ timeout: options.timeoutMs ?? 2000, tries: options.tries ?? 2 })

    if (options.servers) resolver.setServers(options.servers)

    const cancel = () => resolver.cancel()

    signal.addEventListener('abort', cancel, { once: true })

    try {
      const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)])

      // Ausência definitiva (NXDOMAIN/NODATA) numa família é normal. Qualquer outra falha (timeout, SERVFAIL,
      // REFUSED...) torna a resposta INCONCLUSIVA: falha fechada em vez de seguir com metade das informações.
      for (const result of [v4, v6]) {
        if (result.status === 'rejected') {
          const code = (result.reason as NodeJS.ErrnoException | undefined)?.code

          if (code !== 'ENODATA' && code !== 'ENOTFOUND') throw new Error('inconclusive answer')
        }
      }

      const addresses = [...(v4.status === 'fulfilled' ? v4.value : []), ...(v6.status === 'fulfilled' ? v6.value : [])]

      if (addresses.length === 0) throw new Error('no addresses')

      return addresses
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

/** Conexão TCP direta ao IP. Passa um `lookup` que sempre falha: se algo tentasse resolver nomes, a conexão quebraria. */
const defaultDialer: Dialer = (address, port, { signal, timeoutMs }) =>
  new Promise<net.Socket>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }

    const socket = net.createConnection({
      host: address,
      port,
      autoSelectFamily: false,
      lookup: ((_hostname: string, _options: unknown, callback: (error: Error) => void) => callback(new Error('lookup disabled'))) as unknown as net.LookupFunction,
    })
    let settled = false

    const finish = (error?: unknown) => {
      if (settled) return

      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)

      if (error) {
        socket.destroy()
        reject(error)
        return
      }

      socket.setNoDelay(true)
      resolve(socket)
    }
    const onConnect = () => finish()
    const onError = () => finish(new OutboundHttpError('CONNECT_FAILED'))
    const onAbort = () => finish(signal.reason)
    const timer = setTimeout(() => finish(new OutboundHttpError('CONNECT_FAILED')), timeoutMs)

    socket.once('connect', onConnect)
    socket.once('error', onError)
    signal.addEventListener('abort', onAbort, { once: true })
  })

// ───────────────────────────── redirects ─────────────────────────────

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const LOCATION_FORBIDDEN = /[\u0000-\u0020\u007f-\u009f\\]/

type HopResult =
  | { kind: 'response'; response: Omit<OutboundResponse, 'url' | 'redirects' | 'durationMs'> }
  | { kind: 'redirect'; status: number; location: string }

// ───────────────────────────── leitura do corpo ─────────────────────────────

type BodyRead = { body: Buffer; wire: number; decoded: number; truncated: boolean }

/**
 * Lê o corpo em stream com limite na rede (comprimido) e depois de descomprimir. Ao estourar um limite: recusa
 * (padrão) ou, em modo `truncate`, guarda o que cabe, fecha a conexão e devolve `truncated: true`. Nunca lê além
 * do limite (a conexão é destruída), respeita backpressure e não deixa o descompressor acumular saída.
 */
const readResponseBody = (
  response: http.IncomingMessage,
  decoder: zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress | undefined,
  limits: OutboundLimits,
  truncate: boolean,
  fail: (code: OutboundErrorCode) => OutboundHttpError,
): Promise<BodyRead> =>
  new Promise<BodyRead>((resolve, reject) => {
    const sink: NodeJS.ReadWriteStream & { destroy: () => unknown } = decoder ?? new PassThrough()
    const chunks: Buffer[] = []
    let wire = 0
    let decoded = 0
    let truncated = false
    let settled = false

    const finish = (error?: OutboundHttpError) => {
      if (settled) return

      settled = true
      response.destroy()
      sink.destroy()

      if (error) reject(error)
      else resolve({ body: Buffer.concat(chunks), wire, decoded, truncated })
    }

    sink.on('data', (chunk: Buffer) => {
      if (settled) return

      const room = limits.maxDecodedBytes - decoded

      if (chunk.length > room) {
        if (!truncate) return finish(fail('DECODED_TOO_LARGE'))

        if (room > 0) {
          chunks.push(chunk.subarray(0, room))
          decoded += room
        }

        truncated = true

        return finish()
      }

      decoded += chunk.length
      chunks.push(chunk)
    })
    sink.on('end', () => finish())
    sink.on('error', () => (truncated ? finish() : finish(fail(decoder ? 'DECOMPRESSION_FAILED' : 'PROTOCOL_ERROR'))))

    response.on('data', (chunk: Buffer) => {
      if (settled || truncated) return

      const room = limits.maxResponseBytes - wire
      let piece = chunk

      if (chunk.length > room) {
        if (!truncate) return finish(fail('RESPONSE_TOO_LARGE'))

        piece = chunk.subarray(0, Math.max(room, 0))
        truncated = true
      }

      wire += piece.length

      const flowing = piece.length > 0 ? sink.write(piece) : true

      if (truncated) {
        sink.end()
        response.destroy()
      } else if (!flowing) {
        response.pause()
        sink.once('drain', () => response.resume())
      }
    })
    response.on('end', () => sink.end())
    response.on('error', () => (truncated ? undefined : finish(fail('PROTOCOL_ERROR'))))
    response.on('close', () => {
      if (!response.complete && !truncated) finish(fail('PROTOCOL_ERROR'))
    })
  })

// ───────────────────────────── fábrica ─────────────────────────────

export const createOutboundHttp = (deps: OutboundHttpDeps): OutboundHttp => {
  const dialer = deps.dialer ?? defaultDialer

  const executeHop = async (
    destination: DestinationAllowed,
    options: {
      method: string
      headers: Record<string, string>
      body: Buffer | undefined
      limits: OutboundLimits
      signal: AbortSignal
      hop: number
      followRedirects: boolean
      readBody: boolean
      truncate: boolean
    },
  ): Promise<HopResult> => {
    const { signal, limits, hop } = options
    const fail = (code: OutboundErrorCode, extra: { policyCode?: string; reason?: string } = {}) => new OutboundHttpError(code, { ...extra, hop })

    // 1) DNS: uma resolução por salto; todos os endereços precisam ser aprovados.
    let answers: readonly string[]

    if (destination.hostKind === 'name') {
      try {
        answers = await raceAbort(deps.resolver(destination.hostname, signal), signal)
      } catch (error) {
        if (signal.aborted) throw signal.reason

        throw fail('DNS_FAILED')
      }

      if (!Array.isArray(answers) || answers.length === 0) throw fail('DNS_FAILED')
    } else {
      answers = [destination.ip as string]
    }

    const approved = deps.addressPolicy(answers)

    if (!approved.allowed) {
      throw fail(approved.code === 'NO_ADDRESSES' ? 'DNS_FAILED' : 'DNS_BLOCKED', { policyCode: approved.code, reason: approved.detail })
    }

    // 2) Conexão TCP direta a um IP aprovado + conferência do endereço remoto real, antes de enviar qualquer byte.
    let tcp: net.Socket | undefined
    let remoteAddress = ''

    for (const address of approved.addresses.slice(0, MAX_ADDRESS_ATTEMPTS)) {
      let candidate: net.Socket

      try {
        candidate = await dialer(address, destination.port, { signal, timeoutMs: limits.connectTimeoutMs })
      } catch (error) {
        if (signal.aborted) throw signal.reason

        continue
      }

      candidate.on('error', noop)

      if (!isApprovedRemoteAddress([address], candidate.remoteAddress)) {
        candidate.destroy()
        throw fail('REMOTE_ADDRESS_MISMATCH')
      }

      tcp = candidate
      remoteAddress = address
      break
    }

    if (!tcp) throw fail('CONNECT_FAILED')

    let transport: net.Socket = tcp
    const kill = () => {
      transport.destroy()
      tcp?.destroy()
    }

    signal.addEventListener('abort', kill, { once: true })

    try {
      // 3) TLS por cima do socket já verificado. SNI e validação do certificado usam o hostname ORIGINAL.
      if (destination.protocol === 'https:') {
        transport = await new Promise<tls.TLSSocket>((resolve, reject) => {
          const secure = tls.connect({
            socket: tcp,
            ...(destination.hostKind === 'name' ? { servername: destination.hostname } : { host: destination.hostname }),
            ALPNProtocols: ['http/1.1'],
            minVersion: 'TLSv1.2',
            rejectUnauthorized: true,
            ...(deps.tls?.ca ? { ca: deps.tls.ca } : {}),
          })

          secure.on('error', () => {
            secure.destroy()
            reject(fail('TLS_FAILED'))
          })
          secure.once('secureConnect', () => {
            if (secure.authorized) {
              resolve(secure)
            } else {
              secure.destroy()
              reject(fail('TLS_FAILED'))
            }
          })
        })
      }

      if (signal.aborted) throw signal.reason

      // 4) Requisição HTTP/1.1 sobre o socket pronto. Sem Agent: um socket por requisição, `Connection: close`.
      const target = new URL(destination.url)
      const requestHeaders: Record<string, string> = { ...options.headers, host: target.host, connection: 'close' }

      if (options.body) requestHeaders['content-length'] = String(options.body.length)

      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const request = http.request(
          {
            createConnection: () => transport,
            method: options.method,
            path: `${target.pathname}${target.search}`,
            headers: requestHeaders,
            setHost: false,
            maxHeaderSize: limits.maxHeaderBytes,
            insecureHTTPParser: false,
          },
          resolve,
        )

        request.once('error', (error: NodeJS.ErrnoException) => {
          if (signal.aborted) {
            reject(signal.reason)
          } else if (error.code === 'HPE_HEADER_OVERFLOW') {
            reject(fail('HEADERS_TOO_LARGE'))
          } else if (destination.protocol === 'https:') {
            reject(fail('TLS_FAILED'))
          } else {
            reject(fail('PROTOCOL_ERROR'))
          }
        })
        request.end(options.body)
      })

      const status = response.statusCode ?? 0
      const headers = response.headers as Record<string, string | string[]>

      if (options.followRedirects && REDIRECT_STATUSES.has(status) && typeof headers.location === 'string' && headers.location !== '') {
        response.destroy()

        return { kind: 'redirect', status, location: headers.location }
      }

      // 5) Corpo em stream, com limite na rede e depois de descomprimir.
      let body: Buffer = Buffer.alloc(0)
      let wire = 0
      let decoded = 0
      let truncated = false
      const hasBody = options.method !== 'HEAD' && status >= 200 && status !== 204 && status !== 304

      if (!options.readBody || !hasBody) {
        response.destroy()
      } else {
        const encodingHeader = String(headers['content-encoding'] ?? 'identity').trim().toLowerCase()
        const declared = Number(headers['content-length'])

        if (!options.truncate && Number.isFinite(declared) && declared > limits.maxResponseBytes) throw fail('RESPONSE_TOO_LARGE')

        const decoder =
          encodingHeader === 'identity' || encodingHeader === ''
            ? undefined
            : encodingHeader === 'gzip' || encodingHeader === 'x-gzip'
              ? zlib.createGunzip()
              : encodingHeader === 'deflate'
                ? zlib.createInflate()
                : encodingHeader === 'br'
                  ? zlib.createBrotliDecompress()
                  : null

        if (decoder === null) throw fail('UNSUPPORTED_ENCODING')

        const read = await readResponseBody(response, decoder, limits, options.truncate, fail)

        body = read.body
        wire = read.wire
        decoded = read.decoded
        truncated = read.truncated
      }

      return {
        kind: 'response',
        response: {
          status,
          statusText: response.statusMessage ?? '',
          headers,
          body,
          remoteAddress,
          bytesOnWire: wire,
          bytesDecoded: decoded,
          truncated,
        },
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason

      throw error
    } finally {
      signal.removeEventListener('abort', kill)
      kill()
    }
  }

  const request = async (input: OutboundRequest): Promise<OutboundResponse> => {
    const startedAt = Date.now()
    const limits = resolveLimits(input?.limits)
    const method = (input?.method ?? 'GET').toUpperCase()

    if (typeof input?.url !== 'string' || !METHODS.has(method)) throw new OutboundHttpError('INVALID_REQUEST')

    let headers = buildHeaders(input.headers)
    let body: Buffer | undefined

    if (input.body !== undefined) {
      body = typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : Buffer.from(input.body)

      if (method === 'GET' || method === 'HEAD' || body.length > limits.maxRequestBodyBytes) {
        throw new OutboundHttpError('INVALID_REQUEST')
      }
    }

    if (input.signal?.aborted) throw new OutboundHttpError('ABORTED')

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new OutboundHttpError('TIMEOUT')), limits.deadlineMs)
    const onExternalAbort = () => controller.abort(new OutboundHttpError('ABORTED'))

    input.signal?.addEventListener('abort', onExternalAbort, { once: true })

    try {
      const followRedirects = input.followRedirects !== false
      const visited = new Set<string>()
      let current: string = input.url
      let currentMethod = method
      let previous: DestinationAllowed | undefined
      let redirects = 0

      for (;;) {
        const destination = validateDestinationUrl(current)

        if (!destination.allowed) {
          throw new OutboundHttpError(redirects === 0 ? 'DESTINATION_BLOCKED' : 'REDIRECT_BLOCKED', {
            policyCode: destination.code,
            reason: destination.detail,
            hop: redirects,
          })
        }

        if (previous) {
          if (previous.protocol === 'https:' && destination.protocol === 'http:') {
            throw new OutboundHttpError('REDIRECT_DOWNGRADE', { hop: redirects })
          }

          // Origem = protocolo + hostname + porta. Ao mudar de origem, NENHUM header fornecido pelo usuário segue: o conector
          // recomeça dos seus próprios headers (sem lista de nomes "sensíveis", que sempre deixaria passar algum segredo
          // com nome inesperado). `headers` é reatribuído, então um retorno posterior à origem inicial não restaura nada.
          if (!isSameOrigin(previous, destination)) {
            headers = connectorHeaders()
          }
        }

        if (visited.has(destination.url)) throw new OutboundHttpError('REDIRECT_LOOP', { hop: redirects })

        visited.add(destination.url)

        const result = await executeHop(destination, {
          method: currentMethod,
          headers,
          body,
          limits,
          signal: controller.signal,
          hop: redirects,
          followRedirects,
          readBody: input.readBody !== false,
          truncate: input.onBodyLimit === 'truncate',
        })

        if (result.kind === 'response') {
          return { ...result.response, url: destination.url, redirects, durationMs: Date.now() - startedAt }
        }

        if (redirects >= limits.maxRedirects) throw new OutboundHttpError('TOO_MANY_REDIRECTS', { hop: redirects })

        if (LOCATION_FORBIDDEN.test(result.location)) {
          throw new OutboundHttpError('REDIRECT_BLOCKED', { policyCode: 'FORBIDDEN_CHARACTERS', hop: redirects + 1 })
        }

        let next: string

        try {
          next = new URL(result.location, destination.url).href
        } catch {
          throw new OutboundHttpError('REDIRECT_BLOCKED', { policyCode: 'INVALID_URL', hop: redirects + 1 })
        }

        // Semântica HTTP: 303 (e 301/302 com POST) viram GET sem corpo; 307/308 preservam método e corpo,
        // mas o corpo só segue para a MESMA origem.
        const toGet = result.status === 303 ? currentMethod !== 'HEAD' : (result.status === 301 || result.status === 302) && currentMethod === 'POST'

        if (toGet) {
          currentMethod = 'GET'
          body = undefined
        } else if (body) {
          const target = validateDestinationUrl(next)

          if (target.allowed && originOf(target) !== originOf(destination)) {
            throw new OutboundHttpError('REDIRECT_BODY_BLOCKED', { hop: redirects + 1 })
          }
        }

        previous = destination
        current = next
        redirects += 1
      }
    } catch (error) {
      if (error instanceof OutboundHttpError) throw error

      if (controller.signal.aborted) throw controller.signal.reason

      throw new OutboundHttpError('PROTOCOL_ERROR')
    } finally {
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onExternalAbort)
    }
  }

  return { request }
}

/**
 * Instância de produção: DNS do sistema + política pública estrita. É a ÚNICA que código de aplicação deve usar
 * (quando for integrada, em etapa futura). Não há como alterá-la por configuração.
 */
export const outboundHttp: OutboundHttp = createOutboundHttp({
  resolver: createCaresResolver(),
  addressPolicy: validateResolvedAddresses,
})
