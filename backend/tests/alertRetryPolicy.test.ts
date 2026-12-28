/**
 * 01C.12B-4: curva de retry com jitter, Retry-After, validação de configuração e rodapé. Sem banco, relógio real nem aleatoriedade global.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readAlertDeliveryConfig } from '../src/services/alertDeliveryConfig'
import { deliveryFooter } from '../src/services/alertDeliveryOutcome'
import { DEFAULT_RETRY_DELAYS_MS, MAX_RETRY_AFTER_MS, createRetryPolicy, retryDelayTable } from '../src/services/alertRetryPolicy'
import { parseRetryAfter } from '../src/services/alertNotifier'

const NOMINAL = [30_000, 120_000, 480_000, 1_800_000, 7_200_000]

describe('01C.12B-4 retry curve', () => {
  it('the default nominal curve is 30s, 2min, 8min, 30min, 2h and repeats the last interval beyond the table', () => {
    assert.deepEqual([...DEFAULT_RETRY_DELAYS_MS], NOMINAL)

    const policy = createRetryPolicy({ jitter: 0, rng: () => 0.5 })

    assert.deepEqual([1, 2, 3, 4, 5, 6, 9].map((attempts) => policy({ attempts })), [...NOMINAL, 7_200_000, 7_200_000])
  })

  it('jitter is deterministic with an injected RNG, symmetric and bounded: never below 85% nor above 115% of the nominal interval', () => {
    for (const [attempts, nominal] of NOMINAL.entries()) {
      const low = createRetryPolicy({ rng: () => 0 })({ attempts: attempts + 1 })
      const mid = createRetryPolicy({ rng: () => 0.5 })({ attempts: attempts + 1 })
      const high = createRetryPolicy({ rng: () => 0.999999 })({ attempts: attempts + 1 })

      assert.equal(low, Math.round(nominal * 0.85))
      assert.equal(mid, nominal)
      assert.ok(high <= nominal * 1.15 && high > nominal * 1.149)
      assert.ok(low >= nominal * 0.85, 'the minimum interval is not drastically reduced')
    }

    const seq = [0.1, 0.9, 0.4]
    let i = 0
    const a = createRetryPolicy({ rng: () => seq[i++ % 3] })
    const first = [1, 2, 3].map((attempts) => a({ attempts }))

    i = 0

    assert.deepEqual([1, 2, 3].map((attempts) => createRetryPolicy({ rng: () => seq[i++ % 3] })({ attempts })), first, 'same RNG, same curve')
    assert.equal(createRetryPolicy({ rng: () => 7 })({ attempts: 1 }), Math.round(30_000 * 1.15), 'an out-of-range RNG cannot escape the bounds')
  })

  it('rejects invalid tables and jitter; the recovery table has one entry per effective attempt', () => {
    assert.throws(() => createRetryPolicy({ delaysMs: [] }))
    assert.throws(() => createRetryPolicy({ delaysMs: [0] }))
    assert.throws(() => createRetryPolicy({ jitter: 0.9 }))
    assert.deepEqual(retryDelayTable(createRetryPolicy({ jitter: 0, rng: () => 0.5 }), 7), [...NOMINAL, 7_200_000, 7_200_000])
  })

  it('Retry-After only lengthens the wait, is capped at one hour and ignores invalid values', () => {
    const policy = createRetryPolicy({ jitter: 0, rng: () => 0.5 })

    assert.equal(policy({ attempts: 1, retryAfterSec: 45 }), 45_000, 'longer than the 30s backoff')
    assert.equal(policy({ attempts: 2, retryAfterSec: 45 }), 120_000, 'never shorter than the backoff')
    assert.equal(policy({ attempts: 1, retryAfterSec: 99_999 }), MAX_RETRY_AFTER_MS, 'capped at one hour')
    assert.equal(policy({ attempts: 5, retryAfterSec: 3600 }), 7_200_000, 'the 2h backoff wins over a 1h request')

    for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY, 0, undefined, null, '30' as unknown as number]) assert.equal(policy({ attempts: 1, retryAfterSec: bad as number }), 30_000, String(bad))
  })
})

describe('01C.12B-4 Retry-After parsing', () => {
  const NOW = Date.parse('2026-12-28T12:00:00Z')

  it('accepts integer seconds and valid HTTP-dates; a past date means "now"; rejects negatives, junk and exaggerations', () => {
    assert.equal(parseRetryAfter('30', undefined, NOW), 30)
    assert.equal(parseRetryAfter(' 120 ', undefined, NOW), 120)
    assert.equal(parseRetryAfter('Mon, 28 Dec 2026 12:01:30 GMT', undefined, NOW), 90)
    assert.equal(parseRetryAfter('Mon, 28 Dec 2026 11:00:00 GMT', undefined, NOW), 0)
    assert.equal(parseRetryAfter(undefined, 2.2, NOW), 3)
    assert.equal(parseRetryAfter(['15'], undefined, NOW), 15)

    for (const bad of ['-5', '1e9', 'soon', '', 'Mon, 28 Dec 2026 12:01:30 +0200', 'Tue, 29 Dec 2027 12:00:00 GMT', '86401']) assert.equal(parseRetryAfter(bad, undefined, NOW), undefined, bad)

    assert.equal(parseRetryAfter(undefined, '10', NOW), undefined)
    assert.equal(parseRetryAfter(undefined, 1e12, NOW), undefined)
  })
})

describe('01C.12B-4 configuration and footer', () => {
  it('has conservative defaults: 4 global, 2 per user, per-channel caps, 1000-pending ceiling, 10 min overrun', () => {
    const config = readAlertDeliveryConfig({})

    assert.deepEqual([config.maxInFlight, config.maxPerUser, config.pendingCeilingPerUser, config.orderOverrunMs, config.retryJitter], [4, 2, 1_000, 600_000, 0.15])
    assert.deepEqual(config.maxPerChannel, { EMAIL: 2, DISCORD: 3, TELEGRAM: 3 })
    assert.deepEqual(config.retryDelaysMs, NOMINAL)
    assert.equal(config.mode, 'inline')
  })

  it('validates the new variables naming only the variable, never the value', () => {
    for (const [name, value] of [['ALERT_RETRY_DELAYS_MS', '30000,abc'], ['ALERT_RETRY_DELAYS_MS', '5'], ['ALERT_RETRY_JITTER', '0.9'], ['ALERT_MAX_PER_USER', '0'], ['ALERT_PENDING_CEILING_PER_USER', '3'], ['ALERT_ORDER_OVERRUN_MS', '99999999']]) {
      assert.throws(() => readAlertDeliveryConfig({ [name]: value }), (error: Error) => error.message.includes(name) && !error.message.includes(value) || (value === '0' && error.message.includes(name)), `${name}=${value}`)
    }
  })

  it('the footer warns about an unconfirmed earlier alert without any monitor data, and keeps the delay marker', () => {
    const now = new Date('2026-12-28T12:10:00Z')
    const footer = deliveryFooter({ deliveryId: 'a1b2c3d4-0000-4000-8000-000000000001', eventAt: new Date('2026-12-28T12:00:00Z'), now, earlierPending: true })

    assert.match(footer, /\[ATRASO\] enviado 10 min/)
    assert.match(footer, /\[ANTERIOR PENDENTE\] há um alerta anterior deste monitor ainda não confirmado/)
    assert.doesNotMatch(deliveryFooter({ deliveryId: 'a1b2c3d4-0000-4000-8000-000000000001', eventAt: now, now }), /ANTERIOR/)
  })
})
