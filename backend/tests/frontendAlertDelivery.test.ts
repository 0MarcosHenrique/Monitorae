/**
 * 01C.12B-5: apresentação do estado de entrega no frontend. A lógica é pura (`frontend/src/lib/alertDelivery.ts`) e o componente
 * de linha é somente apresentação (`AlertDeliveryRow`), então rodam aqui sem navegador (o comportamento em navegador real é validado
 * em separado). O frontend não tem framework de testes e dependências não foram instaladas nesta etapa.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { describe, it } from 'node:test'
import { describeReason, hasActiveDelivery, presentAlert, type AlertView, type DeliveryView } from '../../frontend/src/lib/alertDelivery'
import { AlertDeliveryRow } from '../../frontend/src/components/AlertDeliveryRow'

// react-dom/server do próprio frontend (a mesma versão de react usada pelos componentes)
const frontendRequire = createRequire(path.resolve(__dirname, '..', '..', 'frontend', 'package.json'))
const { createElement } = frontendRequire('react') as typeof import('react')
const { renderToStaticMarkup } = frontendRequire('react-dom/server') as typeof import('react-dom/server')

const fmt = (value: string) => `<<${value}>>`
const delivery = (over: Partial<DeliveryView>): DeliveryView => ({ deliveryId: 'd1', status: 'PENDING', channel: 'DISCORD', attempts: 0, maxAttempts: 6, nextAttemptAt: '2026-12-28T12:00:00.000Z', sentAt: null, lastErrorCode: null, lastHttpStatus: null, createdAt: '2026-12-28T11:00:00.000Z', ...over })
const alert = (over: Partial<AlertView> = {}, d?: Partial<DeliveryView> | null): AlertView => ({ id: 'a1', type: 'DOWN', channel: 'DISCORD', message: 'Endpoint "x" is DOWN', sent: false, sentAt: null, createdAt: '2026-12-28T11:00:00.000Z', legacy: d === null || d === undefined, delivery: d === null || d === undefined ? null : delivery(d), ...over })
const html = (a: AlertView) => renderToStaticMarkup(createElement(AlertDeliveryRow, { alert: a, formatDate: fmt }))

describe('01C.12B-5 presentation of delivery states', () => {
  it('maps every persisted state to an explicit label, tone and text', () => {
    const cases: [string, Partial<DeliveryView>, string, string][] = [
      ['pending without attempt', { status: 'PENDING', attempts: 0 }, 'Pending', 'pending'],
      ['pending after attempt', { status: 'PENDING', attempts: 2, lastErrorCode: 'HTTP_503' }, 'Retry scheduled', 'retry'],
      ['processing', { status: 'PROCESSING' }, 'Processing', 'pending'],
      ['sent', { status: 'SENT', attempts: 1, sentAt: '2026-12-28T11:05:00.000Z' }, 'Delivered', 'up'],
      ['failed', { status: 'FAILED', attempts: 6, lastErrorCode: 'HTTP_404' }, 'Failed', 'down'],
      ['skipped not configured', { status: 'SKIPPED', lastErrorCode: 'CHANNEL_NOT_CONFIGURED' }, 'Not configured', 'neutral'],
      ['skipped worker reason', { status: 'SKIPPED', lastErrorCode: 'NOT_CONFIGURED' }, 'Not configured', 'neutral'],
      ['skipped other', { status: 'SKIPPED', lastErrorCode: 'SOMETHING' }, 'Not sent', 'neutral'],
      ['cancelled', { status: 'CANCELLED', lastErrorCode: 'ENDPOINT_DELETED' }, 'Cancelled', 'neutral'],
      ['unknown future state', { status: 'WEIRD' }, 'Unknown state', 'neutral'],
    ]

    for (const [name, d, label, tone] of cases) {
      const view = presentAlert(alert({}, d))

      assert.deepEqual([view.label, view.tone, view.legacy], [label, tone, false], name)
      assert.ok(view.summary.length > 10, name)
    }
  })

  it('attempts, next attempt and acceptance time appear only where they apply', () => {
    const pending = presentAlert(alert({}, { status: 'PENDING', attempts: 0 }))
    const retry = presentAlert(alert({}, { status: 'PENDING', attempts: 2, nextAttemptAt: '2026-12-28T12:30:00.000Z' }))
    const sent = presentAlert(alert({}, { status: 'SENT', attempts: 1, sentAt: '2026-12-28T11:05:00.000Z', nextAttemptAt: '2026-12-28T12:30:00.000Z' }))
    const failed = presentAlert(alert({}, { status: 'FAILED', attempts: 6, nextAttemptAt: '2026-12-28T12:30:00.000Z' }))

    assert.equal(pending.attempts, null, 'no attempt yet')
    assert.equal(retry.attempts, 'Attempt 2 of 6')
    assert.equal(retry.nextAttemptAt, '2026-12-28T12:30:00.000Z')
    assert.deepEqual([sent.nextAttemptAt, sent.acceptedAt, failed.nextAttemptAt, failed.attempts], [null, '2026-12-28T11:05:00.000Z', null, 'Attempt 6 of 6'])
  })

  it('"Delivered" never claims reading; PROCESSING never claims an in-flight request; UNKNOWN is not a confirmation', () => {
    const sent = presentAlert(alert({}, { status: 'SENT', attempts: 1, sentAt: '2026-12-28T11:05:00.000Z' }))
    const processing = presentAlert(alert({}, { status: 'PROCESSING', attempts: 1 }))
    const unknownRetry = presentAlert(alert({}, { status: 'PENDING', attempts: 1, lastErrorCode: 'OUTCOME_UNKNOWN' }))
    const unknownFailed = presentAlert(alert({}, { status: 'FAILED', attempts: 6, lastErrorCode: 'OUTCOME_UNKNOWN' }))

    assert.match(sent.summary, /does not confirm the message was read/)
    assert.doesNotMatch(processing.summary, /request|sending|in progress/i)
    assert.match(unknownRetry.note ?? '', /may still arrive/)
    assert.equal(unknownRetry.reason, 'Delivery could not be confirmed')
    assert.match(unknownFailed.note ?? '', /may have received/)
    assert.doesNotMatch(`${unknownRetry.summary}${unknownFailed.summary}`, /was not delivered|not received/i)
  })

  it('legacy alerts: sent is "Delivered (legacy)" with its sentAt; unsent is "Not confirmed" with NO retry implied', () => {
    const sent = presentAlert(alert({ sent: true, sentAt: '2026-12-28T11:01:00.000Z' }))
    const unsent = presentAlert(alert({ sent: false }))

    assert.deepEqual([sent.label, sent.legacy, sent.acceptedAt, sent.active], ['Delivered', true, '2026-12-28T11:01:00.000Z', false])
    assert.deepEqual([unsent.label, unsent.legacy, unsent.nextAttemptAt, unsent.attempts, unsent.active], ['Not confirmed', true, null, null, false])
    assert.match(unsent.summary, /No automatic retry/)
    assert.doesNotMatch(unsent.label + unsent.summary, /pending|retry scheduled|waiting/i)
  })

  it('failure reasons are understandable; unknown codes get a safe generic text and never leak raw strings', () => {
    assert.equal(describeReason('HTTP_429'), 'Provider rate limit')
    assert.equal(describeReason('HTTP_503'), 'Provider temporarily unavailable')
    assert.equal(describeReason('NOT_CONFIGURED'), 'Notification channel is not configured')
    assert.equal(describeReason('CHANNEL_NOT_CONFIGURED'), 'Notification channel is not configured')
    assert.equal(describeReason('OUTCOME_UNKNOWN'), 'Delivery could not be confirmed')
    assert.equal(describeReason('INFRA_EXHAUSTED'), 'Delivery infrastructure unavailable')
    assert.equal(describeReason('HTTP_418'), 'Provider returned HTTP 418')
    assert.equal(describeReason('SMTP_451'), 'Email server answered 451')
    assert.equal(describeReason(null), null)

    for (const odd of ['TOTALLY_NEW_CODE', 'https://discord.com/api/webhooks/1/SECRET', '<script>alert(1)</script>', 'Error: connect ECONNREFUSED 10.0.0.1:5432\n at Socket.emit']) {
      const text = describeReason(odd)

      assert.equal(text, 'Unrecognized delivery problem')
      assert.ok(!text!.includes('SECRET') && !text!.includes('ECONNREFUSED'))
    }

    assert.equal(describeReason('TOTALLY_NEW_CODE', 502), 'Provider returned HTTP 502')
  })

  it('only PENDING/PROCESSING deliveries ask the screen to keep refreshing', () => {
    const terminal = [alert({}, { status: 'SENT', attempts: 1 }), alert({}, { status: 'FAILED' }), alert({}, { status: 'SKIPPED' }), alert({}, { status: 'CANCELLED' }), alert({ sent: false })]

    assert.equal(hasActiveDelivery(terminal), false)
    assert.equal(hasActiveDelivery([...terminal, alert({}, { status: 'PENDING' })]), true)
    assert.equal(hasActiveDelivery([alert({}, { status: 'PROCESSING' })]), true)
    assert.equal(hasActiveDelivery([]), false, 'empty state')
  })
})

describe('01C.12B-5 rendered rows', () => {
  it('renders badge text (not only colour), attempts, next attempt, reason and the legacy marker', () => {
    const retry = html(alert({}, { status: 'PENDING', attempts: 2, nextAttemptAt: '2026-12-28T12:30:00.000Z', lastErrorCode: 'HTTP_429' }))

    assert.match(retry, /data-delivery-label="Retry scheduled"/)
    assert.match(retry, /mini-badge retry[^>]*>Retry scheduled</)
    assert.match(retry, /Attempt 2 of 6/)
    assert.match(retry, /Next attempt: &lt;&lt;2026-12-28T12:30:00.000Z&gt;&gt;/)
    assert.match(retry, /Reason: Provider rate limit/)

    const sent = html(alert({ sent: true }, { status: 'SENT', attempts: 1, sentAt: '2026-12-28T11:05:00.000Z' }))

    assert.match(sent, /Accepted by provider: /)
    assert.doesNotMatch(sent, /Next attempt|Reason:/)

    const legacy = html(alert({ sent: false }))

    assert.match(legacy, /Not confirmed \(legacy\)/)
    assert.doesNotMatch(legacy, /Next attempt|Attempt \d/)
    assert.match(html(alert({ sent: true, sentAt: '2026-12-28T11:01:00.000Z' })), /Delivered \(legacy\)/)
  })

  it('escapes hostile text (message and unexpected codes) instead of injecting markup', () => {
    const out = html(alert({ message: '<img src=x onerror=alert(1)>', type: '<b>DOWN</b>' }, { status: 'FAILED', attempts: 1, lastErrorCode: '<script>x</script>' }))

    assert.ok(!out.includes('<img') && !out.includes('<script') && !out.includes('<b>'))
    assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/)
    assert.match(out, /Reason: Unrecognized delivery problem/)
  })
})
