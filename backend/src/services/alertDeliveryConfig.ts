/**
 * Configuração do runtime de entrega durável (01C.12B-3). Função pura sobre um `env` recebido: nada é lido no import e as
 * mensagens de erro citam só o NOME da variável. `ALERT_DELIVERY_MODE` decide qual fluxo o runner usa:
 *   - `inline`  (padrão): o envio inline de sempre (nada de AlertDelivery). É o fluxo de produção até alguém optar.
 *   - `durable`: alerta + AlertDelivery na mesma transação do status; o dispatcher e o worker entregam depois do commit.
 * Voltar de `durable` para `inline` é seguro (ver docs/alert-delivery.md): entregas pendentes não são reenviadas por outro
 * caminho e alertas sem AlertDelivery continuam "legados".
 */
export type AlertDeliveryMode = 'inline' | 'durable'

export type AlertDeliveryConfig = {
  mode: AlertDeliveryMode
  /** Período do ciclo do dispatcher. */
  dispatchIntervalMs: number
  /** Máximo de reservas por ciclo. */
  batchSize: number
  /** Teto GLOBAL de entregas em PROCESSING (todas as instâncias). */
  maxInFlight: number
  /** Concorrência de jobs deste processo (local à instância). */
  concurrency: number
  /** Validade do claim. */
  leaseMs: number
  /** Tempo mínimo de lease que o worker exige antes de iniciar uma tentativa. */
  minLeaseToStartMs: number
  /** Espera após falha de INFRAESTRUTURA antes de iniciar (enqueue que falhou, lease curto). Retries de resultado usam `retryDelaysMs`. */
  retryDelayMs: number
  /** Intervalos nominais de retry (ms) por tentativa efetiva: 30 s, 2 min, 8 min, 30 min, 2 h. */
  retryDelaysMs: number[]
  /** Jitter simétrico do retry, fração em [0, 0.5]. */
  retryJitter: number
  /** Máximo de entregas em PROCESSING por usuário (todas as instâncias). */
  maxPerUser: number
  /** Máximo de entregas em PROCESSING por canal (todas as instâncias). */
  maxPerChannel: Record<'EMAIL' | 'DISCORD' | 'TELEGRAM', number>
  /** Teto de entregas PENDING por usuário que aciona a política de saturação (nada é descartado). */
  pendingCeilingPerUser: number
  /** Depois deste bloqueio, uma entrega mais nova pode ultrapassar uma anterior ainda não resolvida (mesmo monitor e canal). */
  orderOverrunMs: number
  /** Tempo que o shutdown espera pelas entregas em andamento. */
  shutdownGraceMs: number
}

type Env = Record<string, string | undefined>

const intIn = (env: Env, name: string, fallback: number, min: number, max: number): number => {
  const raw = env[name]

  if (raw === undefined || raw === '') return fallback

  const value = Number(raw)

  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`Invalid ${name}: expected an integer between ${min} and ${max}`)

  return value
}

const delays = (env: Env, name: string, fallback: number[]): number[] => {
  const raw = env[name]

  if (raw === undefined || raw === '') return fallback

  const values = raw.split(',').map((part) => Number(part.trim()))

  if (values.length < 1 || values.length > 19 || values.some((v) => !Number.isInteger(v) || v < 1_000 || v > 86_400_000)) throw new Error(`Invalid ${name}: expected 1 to 19 comma-separated integers between 1000 and 86400000`)

  return values
}

const jitter = (env: Env, name: string, fallback: number): number => {
  const raw = env[name]

  if (raw === undefined || raw === '') return fallback

  const value = Number(raw)

  if (!Number.isFinite(value) || value < 0 || value > 0.5) throw new Error(`Invalid ${name}: expected a number between 0 and 0.5`)

  return value
}

/** Só o modo (usado pelo runner a cada transição): um valor inválido em OUTRA variável não pode derrubar health checks. */
export const readAlertDeliveryMode = (env: Env = process.env): AlertDeliveryMode => {
  const mode = env.ALERT_DELIVERY_MODE ?? 'inline'

  if (mode !== 'inline' && mode !== 'durable') throw new Error('Invalid ALERT_DELIVERY_MODE: expected "inline" or "durable"')

  return mode
}

export const readAlertDeliveryConfig = (env: Env = process.env): AlertDeliveryConfig => {
  const mode = readAlertDeliveryMode(env)

  const config: AlertDeliveryConfig = {
    mode,
    dispatchIntervalMs: intIn(env, 'ALERT_DISPATCH_INTERVAL_MS', 20_000, 1_000, 300_000),
    batchSize: intIn(env, 'ALERT_DISPATCH_BATCH_SIZE', 4, 1, 100),
    maxInFlight: intIn(env, 'ALERT_MAX_IN_FLIGHT', 4, 1, 200),
    concurrency: intIn(env, 'ALERT_WORKER_CONCURRENCY', 4, 1, 32),
    leaseMs: intIn(env, 'ALERT_CLAIM_LEASE_MS', 60_000, 5_000, 600_000),
    minLeaseToStartMs: intIn(env, 'ALERT_MIN_LEASE_TO_START_MS', 25_000, 1_000, 300_000),
    retryDelayMs: intIn(env, 'ALERT_RETRY_DELAY_MS', 60_000, 1_000, 3_600_000),
    shutdownGraceMs: intIn(env, 'ALERT_SHUTDOWN_GRACE_MS', 20_000, 1_000, 120_000),
    retryDelaysMs: delays(env, 'ALERT_RETRY_DELAYS_MS', [30_000, 120_000, 480_000, 1_800_000, 7_200_000]),
    retryJitter: jitter(env, 'ALERT_RETRY_JITTER', 0.15),
    maxPerUser: intIn(env, 'ALERT_MAX_PER_USER', 2, 1, 50),
    maxPerChannel: {
      EMAIL: intIn(env, 'ALERT_MAX_PER_CHANNEL_EMAIL', 2, 1, 50),
      DISCORD: intIn(env, 'ALERT_MAX_PER_CHANNEL_DISCORD', 3, 1, 50),
      TELEGRAM: intIn(env, 'ALERT_MAX_PER_CHANNEL_TELEGRAM', 3, 1, 50),
    },
    pendingCeilingPerUser: intIn(env, 'ALERT_PENDING_CEILING_PER_USER', 1_000, 10, 100_000),
    orderOverrunMs: intIn(env, 'ALERT_ORDER_OVERRUN_MS', 600_000, 1_000, 3_600_000),
  }

  if (config.minLeaseToStartMs >= config.leaseMs) throw new Error('Invalid ALERT_MIN_LEASE_TO_START_MS: must be smaller than ALERT_CLAIM_LEASE_MS')

  return config
}
