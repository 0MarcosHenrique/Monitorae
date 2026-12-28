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
  /** Intervalo básico (conservador) entre retries; a política exponencial é do 12B-4. */
  retryDelayMs: number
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
    batchSize: intIn(env, 'ALERT_DISPATCH_BATCH_SIZE', 8, 1, 100),
    maxInFlight: intIn(env, 'ALERT_MAX_IN_FLIGHT', 8, 1, 200),
    concurrency: intIn(env, 'ALERT_WORKER_CONCURRENCY', 4, 1, 32),
    leaseMs: intIn(env, 'ALERT_CLAIM_LEASE_MS', 60_000, 5_000, 600_000),
    minLeaseToStartMs: intIn(env, 'ALERT_MIN_LEASE_TO_START_MS', 25_000, 1_000, 300_000),
    retryDelayMs: intIn(env, 'ALERT_RETRY_DELAY_MS', 60_000, 1_000, 3_600_000),
    shutdownGraceMs: intIn(env, 'ALERT_SHUTDOWN_GRACE_MS', 20_000, 1_000, 120_000),
  }

  if (config.minLeaseToStartMs >= config.leaseMs) throw new Error('Invalid ALERT_MIN_LEASE_TO_START_MS: must be smaller than ALERT_CLAIM_LEASE_MS')

  return config
}
