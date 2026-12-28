/**
 * Política de retry das entregas duráveis (01C.12B-4). Funções PURAS (sem banco, relógio nem aleatoriedade global):
 * o RNG é injetável, então a curva é determinística nos testes.
 *
 *  - O máximo de tentativas efetivas é `AlertDelivery.maxAttempts` (6). Cada retry espera o intervalo NOMINAL da tentativa que
 *    acabou de falhar: 30 s, 2 min, 8 min, 30 min, 2 h (a sexta falha esgota a entrega: FAILED, sem retry infinito).
 *  - Jitter simétrico e limitado (padrão ±15%): desincroniza instâncias sem derrubar o intervalo mínimo (>= 85% do nominal).
 *  - `Retry-After` sanitizado do provedor só pode ALONGAR a espera (nunca encurtá-la) e é limitado a 1 hora. Ele não altera
 *    o limite de tentativas: a tentativa já foi contada ao iniciar.
 *  - Quem decide se há retry é o tipo do resultado (PERMANENT nunca chega aqui); UNKNOWN pode ser reenviado, com o risco
 *    documentado de duplicação externa.
 */
export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 480_000, 1_800_000, 7_200_000]
export const DEFAULT_RETRY_JITTER = 0.15
/** Teto da espera pedida pelo provedor (`Retry-After`). */
export const MAX_RETRY_AFTER_MS = 60 * 60 * 1000

export type RetryPolicyOptions = {
  /** Intervalos nominais, em ms, indexados por (tentativas efetivas - 1). Além do fim, repete o último. */
  delaysMs?: readonly number[]
  /** Fração do jitter simétrico, em [0, 0.5]. */
  jitter?: number
  /** RNG em [0, 1). Padrão: Math.random. */
  rng?: () => number
}

export type RetryDelayInput = { attempts: number; retryAfterSec?: number | null }
export type RetryPolicy = (input: RetryDelayInput) => number

const validRetryAfterMs = (sec: unknown): number => {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return 0

  return Math.min(Math.ceil(sec) * 1000, MAX_RETRY_AFTER_MS)
}

export const createRetryPolicy = ({ delaysMs = DEFAULT_RETRY_DELAYS_MS, jitter = DEFAULT_RETRY_JITTER, rng = Math.random }: RetryPolicyOptions = {}): RetryPolicy => {
  if (delaysMs.length === 0 || delaysMs.some((ms) => !Number.isFinite(ms) || ms < 1)) throw new Error('Invalid retry delays')
  if (!(jitter >= 0 && jitter <= 0.5)) throw new Error('Invalid retry jitter')

  return ({ attempts, retryAfterSec }) => {
    const nominal = delaysMs[Math.min(Math.max(Math.trunc(attempts) || 1, 1), delaysMs.length) - 1]
    const draw = Math.min(Math.max(rng(), 0), 1)
    const backoff = Math.round(nominal * (1 - jitter + 2 * jitter * draw))

    // O provedor pode pedir MAIS tempo; nunca menos que o backoff.
    return Math.max(backoff, validRetryAfterMs(retryAfterSec))
  }
}

/** Intervalos por tentativa (1..n) para uma recuperação em lote no SQL (um jitter por chamada). */
export const retryDelayTable = (policy: RetryPolicy, maxAttempts: number): number[] => Array.from({ length: maxAttempts }, (_, i) => policy({ attempts: i + 1 }))
