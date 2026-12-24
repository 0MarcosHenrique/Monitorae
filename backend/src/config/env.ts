/**
 * Leitura e validação centralizada das configurações de segurança.
 *
 * Funções puras: recebem o "env" como argumento (facilita testes) e NUNCA
 * incluem valores de variáveis nas mensagens de erro, apenas os nomes.
 */

export type Env = Record<string, string | undefined>

export class ConfigError extends Error {
  readonly issues: string[]

  constructor(issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`)
    this.name = 'ConfigError'
    this.issues = issues
  }
}

export type AuthConfig = {
  secret: string
  ttlSeconds: number
}

export type RedisConnectionOptions = {
  host: string
  port: number
  username?: string
  password: string
  db: number
  tls?: Record<string, never>
  maxRetriesPerRequest: null
}

export type SessionConfig = {
  /** Expiração absoluta da sessão (sem renovação). */
  ttlSeconds: number
  cookieName: string
  csrfCookieName: string
  /** `Secure` nos cookies: obrigatório em produção, desligado em desenvolvimento (HTTP local). */
  secureCookies: boolean
}

export type AppConfig = {
  nodeEnv: string
  isProduction: boolean
  port: number
  corsOrigins: string[]
  auth: AuthConfig
  session: SessionConfig
  redis: RedisConnectionOptions
}

const MIN_SECRET_BYTES = 32 // 256 bits
const MIN_REDIS_PASSWORD_LENGTH = 16
const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 7
const MIN_TTL_SECONDS = 60
const MAX_TTL_SECONDS = 60 * 60 * 24 * 30
const DEFAULT_PORT = 3001
const DEV_DEFAULT_CORS_ORIGINS = ['http://localhost:3000']

const KNOWN_PLACEHOLDERS = new Set([
  'change-me-in-production',
  'monitorae-dev-secret',
  'changeme',
  'secret',
  'password',
  'default',
  'test',
  'dev',
])

const PLACEHOLDER_PATTERN = /change.?me|placeholder|example|replace|your[-_ ]?(secret|password|key)|dev-secret|generate|[<>]/i

export const looksLikePlaceholder = (value: string) => {
  return KNOWN_PLACEHOLDERS.has(value.toLowerCase()) || PLACEHOLDER_PATTERN.test(value)
}

/**
 * Decodifica o segredo como hex (preferido) ou base64/base64url.
 * Retorna null se o formato não for reconhecido.
 */
const decodeSecret = (raw: string): Buffer | null => {
  if (/^[0-9a-fA-F]+$/.test(raw) && raw.length % 2 === 0) {
    return Buffer.from(raw, 'hex')
  }

  if (/^[A-Za-z0-9_-]+={0,2}$/.test(raw) || /^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    const unpadded = raw.replace(/=+$/, '')

    if (unpadded.length % 4 === 1) {
      return null
    }

    return Buffer.from(unpadded, 'base64')
  }

  return null
}

const validateSecret = (raw: string | undefined, issues: string[]): string | null => {
  if (raw === undefined || raw === '') {
    issues.push(
      'AUTH_TOKEN_SECRET is required. Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
    )
    return null
  }

  if (raw !== raw.trim()) {
    issues.push('AUTH_TOKEN_SECRET must not have leading or trailing whitespace.')
    return null
  }

  if (looksLikePlaceholder(raw)) {
    issues.push('AUTH_TOKEN_SECRET looks like a placeholder or a known default value. Generate a random one.')
    return null
  }

  const bytes = decodeSecret(raw)

  if (!bytes) {
    issues.push('AUTH_TOKEN_SECRET must be hexadecimal (64+ chars) or base64/base64url encoded random bytes.')
    return null
  }

  if (bytes.length < MIN_SECRET_BYTES) {
    issues.push(`AUTH_TOKEN_SECRET must contain at least ${MIN_SECRET_BYTES} random bytes (256 bits).`)
    return null
  }

  // Heurística contra valores repetitivos (ex.: "aaaa...", "0123..." curtos). Não prova entropia.
  if (new Set(bytes).size < 16) {
    issues.push('AUTH_TOKEN_SECRET has too little variety and does not look randomly generated.')
    return null
  }

  return raw
}

const parseInteger = (raw: string) => (/^\d+$/.test(raw) ? Number(raw) : NaN)

export const parseAuthConfig = (env: Env, issues: string[]): AuthConfig | null => {
  const secret = validateSecret(env.AUTH_TOKEN_SECRET, issues)
  let ttlSeconds = DEFAULT_TTL_SECONDS

  if (env.AUTH_TOKEN_TTL_SECONDS !== undefined && env.AUTH_TOKEN_TTL_SECONDS !== '') {
    const parsed = parseInteger(env.AUTH_TOKEN_TTL_SECONDS)

    if (!Number.isInteger(parsed) || parsed < MIN_TTL_SECONDS || parsed > MAX_TTL_SECONDS) {
      issues.push(
        `AUTH_TOKEN_TTL_SECONDS must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}.`,
      )
    } else {
      ttlSeconds = parsed
    }
  }

  return secret ? { secret, ttlSeconds } : null
}

export const parsePort = (env: Env, issues: string[]): number => {
  const raw = env.PORT

  if (raw === undefined || raw === '') {
    return DEFAULT_PORT
  }

  const parsed = parseInteger(raw)

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    issues.push('PORT must be an integer between 1 and 65535.')
    return DEFAULT_PORT
  }

  return parsed
}

export const parseCorsOrigins = (env: Env, isProduction: boolean, issues: string[]): string[] => {
  const raw = env.CORS_ORIGINS

  if (raw === undefined || raw.trim() === '') {
    if (isProduction) {
      issues.push('CORS_ORIGINS is required in production (comma-separated list of allowed origins).')
      return []
    }

    return [...DEV_DEFAULT_CORS_ORIGINS]
  }

  const origins = new Set<string>()

  raw.split(',').forEach((entry, index) => {
    const candidate = entry.trim()
    const label = `CORS_ORIGINS entry #${index + 1}`

    if (candidate === '') {
      return
    }

    if (candidate === '*' || candidate.toLowerCase() === 'null') {
      issues.push(`${label} must be an explicit origin (wildcard and "null" are not allowed).`)
      return
    }

    let parsed: URL

    try {
      parsed = new URL(candidate)
    } catch {
      issues.push(`${label} is not a valid URL.`)
      return
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      issues.push(`${label} must use http or https.`)
      return
    }

    if (parsed.origin !== candidate.replace(/\/$/, '')) {
      issues.push(`${label} must be an origin only (scheme://host[:port], without path, query or credentials).`)
      return
    }

    if (isProduction && parsed.protocol !== 'https:') {
      issues.push(`${label} must use https in production (session cookies are Secure).`)
      return
    }

    origins.add(parsed.origin)
  })

  if (origins.size === 0 && !issues.some((issue) => issue.startsWith('CORS_ORIGINS'))) {
    issues.push('CORS_ORIGINS must contain at least one origin.')
  }

  return [...origins]
}

export const parseRedisConfig = (env: Env, issues: string[]): RedisConnectionOptions | null => {
  const raw = env.REDIS_URL

  if (!raw) {
    issues.push('REDIS_URL is required (format: redis://:<password>@host:6379).')
    return null
  }

  let url: URL

  try {
    url = new URL(raw)
  } catch {
    issues.push('REDIS_URL is not a valid URL.')
    return null
  }

  if (url.protocol !== 'redis:' && url.protocol !== 'rediss:') {
    issues.push('REDIS_URL must use the redis:// or rediss:// scheme.')
    return null
  }

  let password = ''

  try {
    password = decodeURIComponent(url.password)
  } catch {
    issues.push('REDIS_URL contains an invalid percent-encoded password.')
    return null
  }

  if (!password) {
    issues.push('REDIS_URL must include a password (Redis authentication is mandatory).')
    return null
  }

  if (password.length < MIN_REDIS_PASSWORD_LENGTH || looksLikePlaceholder(password)) {
    issues.push(
      `REDIS_URL password must be a random value with at least ${MIN_REDIS_PASSWORD_LENGTH} characters (not a placeholder).`,
    )
    return null
  }

  const dbMatch = url.pathname.match(/^\/(\d+)$/)

  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password,
    db: dbMatch ? Number(dbMatch[1]) : 0,
    tls: url.protocol === 'rediss:' ? {} : undefined,
    maxRetriesPerRequest: null,
  }
}

/**
 * Lê as configurações do ambiente do backend. Lança ConfigError (com TODOS os
 * problemas encontrados) se algo estiver ausente ou inválido.
 */
export const loadConfig = (env: Env): AppConfig => {
  const issues: string[] = []
  const nodeEnv = (env.NODE_ENV || 'development').trim().toLowerCase()
  const isProduction = nodeEnv === 'production'

  const auth = parseAuthConfig(env, issues)
  const port = parsePort(env, issues)
  const corsOrigins = parseCorsOrigins(env, isProduction, issues)
  const redis = parseRedisConfig(env, issues)

  if (!env.DATABASE_URL) {
    issues.push('DATABASE_URL is required.')
  }

  if (issues.length > 0 || !auth || !redis) {
    throw new ConfigError(issues)
  }

  // Em produção os cookies usam o prefixo __Host- (exige Secure, Path=/ e nenhum Domain).
  const session: SessionConfig = {
    ttlSeconds: auth.ttlSeconds,
    cookieName: isProduction ? '__Host-monitorae_session' : 'monitorae_session',
    csrfCookieName: isProduction ? '__Host-monitorae_csrf' : 'monitorae_csrf',
    secureCookies: isProduction,
  }

  return { nodeEnv, isProduction, port, corsOrigins, auth, session, redis }
}

/** Valida apenas a parte de autenticação (usada pelo serviço de tokens). */
export const readAuthConfig = (env: Env): AuthConfig => {
  const issues: string[] = []
  const auth = parseAuthConfig(env, issues)

  if (issues.length > 0 || !auth) {
    throw new ConfigError(issues)
  }

  return auth
}
