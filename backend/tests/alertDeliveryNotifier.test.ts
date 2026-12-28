/**
 * 01C.12B-2: notificador com resultado ESTRUTURADO. Provedores SIMULADOS: Discord/Telegram trocam só
 * `outboundHttp.request` (a validação de destino e a política SSRF rodam de verdade) e o SMTP é um servidor FALSO e local
 * com respostas roteirizadas. Nada contata provedor real, nada usa banco, nada cria AlertDelivery nem envia em duplicidade.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, afterEach, before, describe, it, mock } from 'node:test'
import { OutboundHttpError } from '../src/security/outboundHttp'
import { buildDeliveryContent, classifyError, classifyHttpStatus, deliveryFooter, deliveryRef, smtpMessageId } from '../src/services/alertDeliveryOutcome'
import { attemptDelivery, deliverAlert, EmailDeliveryTimeoutError, type DeliveryOutcome } from '../src/services/alertNotifier'
import { outboundHttp } from '../src/security/outboundHttp'
import { WebhookConfigError, WebhookResponseError } from '../src/lib/safeLog'

const TOKEN = 'FAKE-TOKEN-0123456789-abcdefghij'
const DISCORD_URL = `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`
const TELEGRAM_TOKEN = '123456789:ABCdefGHIjklMNOpqrsTUVwxyz0123456789'
const SMTP_PASS = 'FAKE-SMTP-PASSWORD-123'
const DELIVERY = '0b9f6c52-8d3e-4f7a-9a41-5c2e7d1b3a60'
const saved = { ...process.env }
const logs: string[] = []
const originalError = console.error

before(() => {
  console.error = (...args: unknown[]) => void logs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
})
after(() => {
  console.error = originalError
})
afterEach(() => {
  mock.restoreAll()
  process.env = { ...saved }
  logs.length = 0
})

const discord = () => void (process.env.DISCORD_WEBHOOK_URL = DISCORD_URL)
const telegram = () => Object.assign(process.env, { TELEGRAM_BOT_TOKEN: TELEGRAM_TOKEN, TELEGRAM_CHAT_ID: '-100123' })
// 2xx: corpo de sucesso do provedor (o Telegram exige {"ok":true}); demais: texto do provedor, que NUNCA pode vazar.
const respond = (status: number, body?: string, headers: Record<string, string> = {}) => mock.method(outboundHttp, 'request', async () => ({ status, headers, body: Buffer.from(body ?? (status >= 200 && status < 300 ? '{"ok":true}' : `provider says ${TOKEN}`)) }) as never)
const fail = (error: unknown) => mock.method(outboundHttp, 'request', async () => { throw error })
const sentBody = (call: number, spy: ReturnType<typeof respond>) => JSON.parse(String((spy.mock.calls[call].arguments[0] as { body: string }).body)) as Record<string, string>

// ---- SMTP falso e roteirizado ----------------------------------------------------------------------------------------
type Script = { auth?: string; mail?: string | 'drop'; rcpt?: string; dataEnd?: string | 'drop' }
type Fake = { port: number; messages: string[]; commands: string[]; close: () => void }
const fakeSmtp = (script: Script = {}): Promise<Fake> =>
  new Promise((resolve) => {
    const messages: string[] = []
    const commands: string[] = []
    const sockets: net.Socket[] = []
    const server = net.createServer((socket) => {
      sockets.push(socket)
      let buffer = ''
      let data = false

      socket.on('error', () => undefined)
      socket.write('220 fake.invalid ESMTP\r\n')
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1')

        for (;;) {
          if (data) {
            const end = buffer.indexOf('\r\n.\r\n')

            if (end < 0) return
            messages.push(buffer.slice(0, end))
            buffer = buffer.slice(end + 5)
            data = false
            if (script.dataEnd === 'drop') return void socket.destroy()
            socket.write(`${script.dataEnd ?? '250 queued'}\r\n`)
            continue
          }

          const eol = buffer.indexOf('\r\n')

          if (eol < 0) return

          const line = buffer.slice(0, eol)

          buffer = buffer.slice(eol + 2)
          commands.push(line.split(' ').slice(0, 2).join(' ').replace(/^(AUTH PLAIN).*/, '$1'))
          if (/^EHLO/i.test(line)) socket.write('250-fake.invalid\r\n250 AUTH PLAIN\r\n')
          else if (/^AUTH/i.test(line)) socket.write(`${script.auth ?? '235 ok'}\r\n`)
          else if (/^MAIL/i.test(line)) script.mail === 'drop' ? socket.destroy() : socket.write(`${script.mail ?? '250 ok'}\r\n`)
          else if (/^RCPT/i.test(line)) socket.write(`${script.rcpt ?? '250 ok'}\r\n`)
          else if (/^DATA/i.test(line)) {
            socket.write('354 go\r\n')
            data = true
          } else socket.write('221 bye\r\n')
        }
      })
    })

    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, messages, commands, close: () => { for (const s of sockets) s.destroy(); server.close() } }))
  })
const smtpEnv = (port: number, from = 'alerts@monitor.example.test') => Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_USER: 'smtp-user-xyz', SMTP_PASS, ALERT_EMAIL_FROM: from, ALERT_EMAIL_TO: 'to@example.test' })
const SMTP_PASS_VALUE = SMTP_PASS
void SMTP_PASS_VALUE
const withSmtp = async (script: Script, run: (fake: Fake) => Promise<void>, from?: string) => {
  const fake = await fakeSmtp(script)

  try {
    smtpEnv(fake.port, from)
    await run(fake)
  } finally {
    fake.close()
  }
}
const kindOf = (o: DeliveryOutcome) => `${o.kind}${'code' in o ? `:${o.code}` : ''}`

describe('01C.12B-2: structured outcomes per channel', () => {
  it('success: Discord, Telegram and SMTP are ACCEPTED (and the boolean adapter says true)', async () => {
    discord()
    telegram()
    respond(204)
    assert.deepEqual(await attemptDelivery('DISCORD', 'm'), { kind: 'ACCEPTED', httpStatus: 204 })
    assert.deepEqual(await attemptDelivery('TELEGRAM', 'm'), { kind: 'ACCEPTED', httpStatus: 204 })
    assert.equal(await deliverAlert('DISCORD', 'm'), true)

    await withSmtp({}, async (fake) => {
      assert.deepEqual(await attemptDelivery('EMAIL', 'm'), { kind: 'ACCEPTED' })
      assert.equal(fake.messages.length, 1)
    })
  })

  it('not configured: every channel reports NOT_CONFIGURED without attempting a request; boolean adapter says false', async () => {
    const spy = respond(200)

    for (const channel of ['DISCORD', 'TELEGRAM', 'EMAIL'] as const) {
      assert.deepEqual(await attemptDelivery(channel, 'm'), { kind: 'NOT_CONFIGURED', code: 'NOT_CONFIGURED' })
      assert.equal(await deliverAlert(channel, 'm'), false)
    }

    assert.equal(spy.mock.callCount(), 0)
    assert.deepEqual(logs, [], 'an unconfigured channel is not an error and logs nothing')
  })

  it('HTTP classification (Discord and Telegram): 2xx accepted; 408/429/5xx transient; 400/401/403/404/410 and other 4xx/3xx permanent', async () => {
    const table: [number, string][] = [
      [200, 'ACCEPTED'], [201, 'ACCEPTED'], [204, 'ACCEPTED'],
      [408, 'TRANSIENT:HTTP_408'], [429, 'TRANSIENT:HTTP_429'], [500, 'TRANSIENT:HTTP_500'], [502, 'TRANSIENT:HTTP_502'], [503, 'TRANSIENT:HTTP_503'], [504, 'TRANSIENT:HTTP_504'],
      [400, 'PERMANENT:HTTP_400'], [401, 'PERMANENT:HTTP_401'], [403, 'PERMANENT:HTTP_403'], [404, 'PERMANENT:HTTP_404'], [410, 'PERMANENT:HTTP_410'], [422, 'PERMANENT:HTTP_422'], [301, 'PERMANENT:HTTP_301'], [307, 'PERMANENT:HTTP_307'],
    ]

    discord()
    telegram()
    for (const [status, expected] of table) {
      mock.restoreAll()
      respond(status)
      for (const channel of ['DISCORD', 'TELEGRAM'] as const) {
        const outcome = await attemptDelivery(channel, 'm')

        assert.equal(kindOf(outcome), expected, `${channel} ${status}`)
        assert.equal((outcome as { httpStatus?: number }).httpStatus, expected === 'ACCEPTED' || /HTTP_/.test(expected) ? status : undefined)
      }
    }

    assert.equal(kindOf(classifyHttpStatus(100)), 'UNKNOWN:HTTP_UNEXPECTED')
  })

  it('network errors: no request left => TRANSIENT; policy => PERMANENT; timeout/abort/unreadable response => UNKNOWN (never proof of failure)', async () => {
    discord()

    const expected: Record<string, string> = {
      DNS_FAILED: 'TRANSIENT', CONNECT_FAILED: 'TRANSIENT', TLS_FAILED: 'TRANSIENT',
      INVALID_REQUEST: 'PERMANENT', HEADER_NOT_ALLOWED: 'PERMANENT', DESTINATION_BLOCKED: 'PERMANENT', DNS_BLOCKED: 'PERMANENT', REMOTE_ADDRESS_MISMATCH: 'PERMANENT',
      TOO_MANY_REDIRECTS: 'PERMANENT', REDIRECT_LOOP: 'PERMANENT', REDIRECT_BLOCKED: 'PERMANENT', REDIRECT_DOWNGRADE: 'PERMANENT', REDIRECT_BODY_BLOCKED: 'PERMANENT',
      TIMEOUT: 'UNKNOWN', ABORTED: 'UNKNOWN', HEADERS_TOO_LARGE: 'UNKNOWN', RESPONSE_TOO_LARGE: 'UNKNOWN', DECODED_TOO_LARGE: 'UNKNOWN', UNSUPPORTED_ENCODING: 'UNKNOWN', DECOMPRESSION_FAILED: 'UNKNOWN', PROTOCOL_ERROR: 'UNKNOWN',
    }

    for (const [code, kind] of Object.entries(expected)) {
      mock.restoreAll()
      fail(new OutboundHttpError(code as never))

      const outcome = await attemptDelivery('DISCORD', 'm')

      assert.deepEqual([outcome.kind, 'code' in outcome ? outcome.code : ''], [kind, code], code)
    }
  })

  it('a timeout after the request left is UNKNOWN, a webhook that cannot be reached is TRANSIENT, and neither is retried inside the notifier (one request each)', async () => {
    discord()

    const timeout = fail(new OutboundHttpError('TIMEOUT'))

    assert.equal(kindOf(await attemptDelivery('DISCORD', 'm')), 'UNKNOWN:TIMEOUT')
    assert.equal(timeout.mock.callCount(), 1)
    mock.restoreAll()

    const serverError = respond(503)

    assert.equal((await attemptDelivery('DISCORD', 'm')).kind, 'TRANSIENT')
    assert.equal(serverError.mock.callCount(), 1, 'the notifier must not retry on its own (no duplication)')
  })

  it('SMTP: accepted; 4xx transient; 5xx permanent; auth failure permanent; dropped before DATA transient; dropped after the body UNKNOWN; refused connection transient', async () => {
    await withSmtp({}, async () => assert.equal((await attemptDelivery('EMAIL', 'm')).kind, 'ACCEPTED'))
    await withSmtp({ rcpt: '550 no such user' }, async () => assert.equal(kindOf(await attemptDelivery('EMAIL', 'm')), 'PERMANENT:SMTP_550'))
    await withSmtp({ rcpt: '451 try later' }, async () => assert.equal(kindOf(await attemptDelivery('EMAIL', 'm')), 'TRANSIENT:SMTP_451'))
    await withSmtp({ dataEnd: '452 insufficient storage' }, async () => assert.equal(kindOf(await attemptDelivery('EMAIL', 'm')), 'TRANSIENT:SMTP_452'))
    await withSmtp({ dataEnd: '554 rejected as spam' }, async () => assert.equal(kindOf(await attemptDelivery('EMAIL', 'm')), 'PERMANENT:SMTP_554'))
    await withSmtp({ auth: '535 bad credentials' }, async () => assert.equal(kindOf(await attemptDelivery('EMAIL', 'm')), 'PERMANENT:SMTP_535'))
    await withSmtp({ mail: 'drop' }, async () => assert.equal((await attemptDelivery('EMAIL', 'm')).kind, 'TRANSIENT'))
    // o corpo foi transmitido e a conexão caiu sem resposta: o provedor pode ter aceitado
    await withSmtp({ dataEnd: 'drop' }, async (fake) => {
      assert.equal(kindOf(await attemptDelivery('EMAIL', 'm')), 'UNKNOWN:SMTP_NETWORK_UNKNOWN')
      assert.equal(fake.messages.length, 1, 'the body did reach the server')
    })

    const closed = await fakeSmtp()

    closed.close()
    await new Promise((resolve) => setTimeout(resolve, 50))
    smtpEnv(closed.port)
    assert.equal((await attemptDelivery('EMAIL', 'm')).kind, 'TRANSIENT')
  })

  it('SMTP overall deadline is UNKNOWN (EMAIL_DEADLINE) and unknown error shapes never become failures or successes by accident', () => {
    const webhook = { isResponseError: () => null, isConfigError: () => false }

    assert.equal(kindOf(classifyError(new EmailDeliveryTimeoutError(), webhook)), 'UNKNOWN:EMAIL_DEADLINE')
    assert.equal(kindOf(classifyError(new Error('anything'), webhook)), 'UNKNOWN:INTERNAL_ERROR')
    assert.equal(kindOf(classifyError('weird', webhook)), 'UNKNOWN:INTERNAL_ERROR')
    assert.equal(kindOf(classifyError({ code: 'ETIMEDOUT', command: 'DATA' }, webhook)), 'UNKNOWN:SMTP_NETWORK_UNKNOWN')
    assert.equal(kindOf(classifyError({ code: 'ETIMEDOUT', command: 'RCPT TO' }, webhook)), 'TRANSIENT:SMTP_NETWORK')
    assert.equal(kindOf(classifyError({ code: 'ESOCKET' }, webhook)), 'UNKNOWN:SMTP_NETWORK_UNKNOWN')
    assert.equal(kindOf(classifyError({ code: 'ECONNECTION', command: 'CONN' }, webhook)), 'UNKNOWN:SMTP_NETWORK_UNKNOWN', 'without evidence a lost connection may have delivered')
    assert.equal(kindOf(classifyError(Object.assign({ code: 'ECONNECTION', command: 'CONN' }, { [Symbol.for('monitorae.smtp.dataStarted')]: false }), webhook)), 'TRANSIENT:SMTP_CONNECT')
    assert.equal(kindOf(classifyError(Object.assign({ code: 'ECONNECTION', command: 'CONN' }, { [Symbol.for('monitorae.smtp.dataStarted')]: true }), webhook)), 'UNKNOWN:SMTP_NETWORK_UNKNOWN')
    assert.equal(kindOf(classifyError(new WebhookResponseError(429), { isResponseError: (e) => (e instanceof WebhookResponseError ? { status: e.httpStatus } : null), isConfigError: () => false })), 'TRANSIENT:HTTP_429')
  })
})

describe('01C.12B-2: security of results, logs and destinations', () => {
  it('results and logs never carry tokens, webhook URLs, SMTP credentials or provider bodies', async () => {
    discord()
    telegram()

    const outcomes: DeliveryOutcome[] = []

    for (const status of [500, 404]) {
      mock.restoreAll()
      respond(status)
      outcomes.push(await attemptDelivery('DISCORD', 'm'), await attemptDelivery('TELEGRAM', 'm'))
    }

    mock.restoreAll()
    fail(new Error(`boom ${DISCORD_URL} ${TELEGRAM_TOKEN}`))
    outcomes.push(await attemptDelivery('DISCORD', 'm'))
    mock.restoreAll()
    await withSmtp({ auth: `535 bad ${SMTP_PASS}` }, async () => void outcomes.push(await attemptDelivery('EMAIL', 'SENSITIVE-MESSAGE')))

    const everything = JSON.stringify(outcomes) + logs.join('\n')

    assert.equal(outcomes.length, 6)
    for (const secret of [TOKEN, TELEGRAM_TOKEN, SMTP_PASS, 'smtp-user-xyz', '127.0.0.1', 'discord.com/api', 'to@example.test', 'provider says', 'SENSITIVE-MESSAGE']) assert.ok(!everything.includes(secret), `leaked "${secret}"`)
    for (const outcome of outcomes) assert.deepEqual(Object.keys(outcome).filter((k) => !['kind', 'code', 'httpStatus'].includes(k)), [])
    for (const outcome of outcomes) if ('code' in outcome) assert.match(outcome.code, /^[A-Z0-9_]{1,64}$/)
  })

  it('SSRF/destination policy is intact: a disallowed webhook or bot token is PERMANENT and no request is made', async () => {
    const spy = respond(200)

    for (const url of ['http://127.0.0.1/api/webhooks/123456789012345678/' + TOKEN, 'https://evil.example.com/api/webhooks/123456789012345678/' + TOKEN, 'https://discord.com@evil.example.com/api/webhooks/123456789012345678/' + TOKEN, 'https://discord.com/api/webhooks/123456789012345678/' + TOKEN + '?x=1']) {
      process.env.DISCORD_WEBHOOK_URL = url
      assert.equal(kindOf(await attemptDelivery('DISCORD', 'm')), 'PERMANENT:WEBHOOK_NOT_ALLOWED', url)
    }

    Object.assign(process.env, { TELEGRAM_BOT_TOKEN: 'x/../../evil', TELEGRAM_CHAT_ID: '1' })
    assert.equal(kindOf(await attemptDelivery('TELEGRAM', 'm')), 'PERMANENT:WEBHOOK_NOT_ALLOWED')
    assert.equal(spy.mock.callCount(), 0)
    assert.equal(kindOf(classifyError(new WebhookConfigError(), { isResponseError: () => null, isConfigError: () => true })), 'PERMANENT:WEBHOOK_NOT_ALLOWED')
  })

  it('requests keep the protected-connector settings (no redirects, bounded) and a body-only message', async () => {
    discord()

    const spy = respond(204)

    await attemptDelivery('DISCORD', '@everyone hi', { delivery: { deliveryId: DELIVERY, eventAt: new Date() } })

    const request = spy.mock.calls[0].arguments[0] as { followRedirects: boolean; limits: { maxRedirects: number }; url: string }

    assert.equal(request.followRedirects, false)
    assert.equal(request.limits.maxRedirects, 0)
    assert.deepEqual(sentBody(0, spy).allowed_mentions, { parse: [] } as never)
    assert.ok(!request.url.includes('Ref'), 'the reference must never travel in the URL')
  })
})

describe('01C.12B-2: delivery identifiers, UTC time and delay marker', () => {
  const eventAt = new Date('2026-12-28T07:00:00-03:00') // 10:00:00Z

  it('short reference is stable, short, derived from the delivery id only, and rejects unsafe ids', () => {
    assert.equal(deliveryRef(DELIVERY), deliveryRef(DELIVERY))
    assert.match(deliveryRef(DELIVERY), /^[0-9A-F]{4}-[0-9A-F]{4}$/)
    assert.notEqual(deliveryRef(DELIVERY), deliveryRef('1b9f6c52-8d3e-4f7a-9a41-5c2e7d1b3a60'))
    assert.ok(!DELIVERY.replace(/-/g, '').toUpperCase().includes(deliveryRef(DELIVERY).replace('-', '')), 'the reference should not just be a slice of the id')
    for (const bad of ['', 'short', 'id with spaces', `${DELIVERY}\r\nBcc: x@evil`, `${DELIVERY}>`]) assert.throws(() => deliveryRef(bad), /Invalid delivery id/)
  })

  it('SMTP Message-ID is deterministic per delivery (same on every attempt), uses the sender domain and cannot be header-injected', () => {
    assert.equal(smtpMessageId(DELIVERY, 'alerts@monitor.example.test'), `<monitorae-delivery.${DELIVERY}@monitor.example.test>`)
    assert.equal(smtpMessageId(DELIVERY, 'Monitorae <alerts@monitor.example.test>'), `<monitorae-delivery.${DELIVERY}@monitor.example.test>`)
    assert.equal(smtpMessageId(DELIVERY, 'alerts@monitor.example.test'), smtpMessageId(DELIVERY, 'alerts@monitor.example.test'))
    assert.notEqual(smtpMessageId(DELIVERY, 'a@x.test'), smtpMessageId('1b9f6c52-8d3e-4f7a-9a41-5c2e7d1b3a60', 'a@x.test'))
    for (const from of ['no-at-sign', 'a@bad domain', 'a@evil.test>\r\nBcc: x@y', '']) assert.match(smtpMessageId(DELIVERY, from), /@monitorae\.invalid>$/, from)
    assert.throws(() => smtpMessageId('x\r\ny', 'a@b.test'), /Invalid delivery id/)
  })

  it('the SMTP transport really sends the same Message-ID, reference and UTC time on two attempts of the same delivery', async () => {
    await withSmtp({}, async (fake) => {
      const delivery = { deliveryId: DELIVERY, eventAt, now: new Date('2026-12-28T10:00:30Z') }

      assert.equal((await attemptDelivery('EMAIL', 'Monitor "api" is DOWN', { delivery })).kind, 'ACCEPTED')
      assert.equal((await attemptDelivery('EMAIL', 'Monitor "api" is DOWN', { delivery })).kind, 'ACCEPTED')

      assert.equal(fake.messages.length, 2)

      const ids = fake.messages.map((m) => /^Message-ID: (.+)$/im.exec(m.replace(/\r\n[ \t]+/g, ' '))?.[1].trim())

      assert.deepEqual(ids, [`<monitorae-delivery.${DELIVERY}@monitor.example.test>`, `<monitorae-delivery.${DELIVERY}@monitor.example.test>`])
      for (const m of fake.messages) {
        assert.match(m, new RegExp(`Ref: ${deliveryRef(DELIVERY)}`))
        assert.match(m, /Evento: 2026-12-28T10:00:00Z UTC/)
      }
    })
  })

  it('Discord and Telegram carry the short reference and the UTC event time in the content', async () => {
    discord()
    telegram()

    const spy = respond(200)
    const delivery = { deliveryId: DELIVERY, eventAt, now: new Date('2026-12-28T10:00:10Z') }

    await attemptDelivery('DISCORD', 'down', { delivery })
    await attemptDelivery('TELEGRAM', 'down', { delivery })

    const texts = [sentBody(0, spy).content, sentBody(1, spy).text]

    for (const text of texts) {
      assert.match(text, /Evento: 2026-12-28T10:00:00Z UTC/)
      assert.match(text, new RegExp(`Ref: ${deliveryRef(DELIVERY)}`))
      assert.doesNotMatch(text, /ATRASO/)
    }
  })

  it('delay marker appears only after MORE than 2 minutes and is never cut off by long messages', () => {
    const at = (ms: number) => ({ deliveryId: DELIVERY, eventAt, now: new Date(eventAt.getTime() + ms) })

    assert.doesNotMatch(deliveryFooter(at(0)), /ATRASO/)
    assert.doesNotMatch(deliveryFooter(at(119_999)), /ATRASO/)
    assert.doesNotMatch(deliveryFooter(at(120_000)), /ATRASO/)
    assert.match(deliveryFooter(at(120_001)), /\[ATRASO\] enviado 2 min depois do evento \(2026-12-28T10:02:00Z UTC\)/)
    assert.match(deliveryFooter(at(45 * 60_000)), /enviado 45 min/)

    const long = buildDeliveryContent('x'.repeat(9000), at(10 * 60_000), 1900)

    assert.ok(long.length <= 1900)
    assert.match(long, /\[ATRASO\]/)
    assert.match(long, new RegExp(`Ref: ${deliveryRef(DELIVERY)}`))
  })

  it('footer holds no URL and no user-controlled text', () => {
    const footer = deliveryFooter({ deliveryId: DELIVERY, eventAt, now: new Date('2026-12-28T11:00:00Z') })

    assert.doesNotMatch(footer, /https?:|@|\/\//)
    assert.equal(footer.split('\n').length, 3)
  })
})

describe('01C.12B-2: compatibility with the inline flow', () => {
  it('without delivery context the content is exactly what the inline flow always sent (no footer, no Message-ID)', async () => {
    discord()
    telegram()

    const spy = respond(204)

    await deliverAlert('DISCORD', 'Endpoint "api" (https://api.example.com) is DOWN')
    await deliverAlert('TELEGRAM', 'Endpoint "api" (https://api.example.com) is DOWN')
    assert.equal(sentBody(0, spy).content, 'Endpoint "api" (https://api.example.com) is DOWN')
    assert.equal(sentBody(1, spy).text, 'Endpoint "api" (https://api.example.com) is DOWN')

    await withSmtp({}, async (fake) => {
      await deliverAlert('EMAIL', 'hello')
      assert.doesNotMatch(fake.messages[0], /monitorae-delivery|Ref:/)
    })
  })

  it('each call performs exactly one provider request (no duplicate sends) and never throws', async () => {
    discord()

    const spy = respond(200)

    await attemptDelivery('DISCORD', 'm')
    await deliverAlert('DISCORD', 'm')
    assert.equal(spy.mock.callCount(), 2)
    mock.restoreAll()
    fail(new Error('unexpected'))
    assert.equal(await deliverAlert('DISCORD', 'm'), false)
    await assert.doesNotReject(attemptDelivery('DISCORD', 'm'))
  })
})

describe('01C.12B-3 ARC-08/09: provider response semantics and Retry-After', () => {
  it('Telegram: only {"ok":true} is acceptance; ok:false is a permanent refusal; a body that is not JSON proves nothing (UNKNOWN)', async () => {
    telegram()
    respond(200, '{"ok":true,"result":{"message_id":1}}')
    assert.equal((await attemptDelivery('TELEGRAM', 'm')).kind, 'ACCEPTED')
    mock.restoreAll()
    respond(200, '{"ok":false,"error_code":400,"description":"Bad Request: chat not found"}')
    assert.deepEqual(await attemptDelivery('TELEGRAM', 'm'), { kind: 'PERMANENT', code: 'TELEGRAM_NOT_OK', httpStatus: 200 })
    for (const body of ['', 'not json', '[]', '{}', '{"ok":"true"}', '{"result":1}']) {
      mock.restoreAll()
      respond(200, body)
      assert.deepEqual(await attemptDelivery('TELEGRAM', 'm'), { kind: 'UNKNOWN', code: 'TELEGRAM_RESPONSE_INVALID' }, JSON.stringify(body))
    }
    assert.equal(await deliverAlert('TELEGRAM', 'm'), false, 'the boolean adapter must not report an unconfirmed Telegram message as delivered')
    assert.ok(!logs.join('\n').includes('chat not found'), 'the provider description must not be logged')
  })

  it('Discord keeps accepting any 2xx (its success body is empty or irrelevant)', async () => {
    discord()
    respond(204, '')
    assert.deepEqual(await attemptDelivery('DISCORD', 'm'), { kind: 'ACCEPTED', httpStatus: 204 })
  })

  it('Retry-After (header) and retry_after (Discord/Telegram body) are captured only when valid and bounded; nothing else is kept', async () => {
    discord()
    telegram()

    const cases: [number, Record<string, string>, string, number | undefined][] = [
      [429, { 'retry-after': '30' }, '', 30],
      [429, {}, '{"retry_after": 2.3}', 3],
      [429, {}, '{"ok":false,"parameters":{"retry_after":17}}', 17],
      [503, { 'retry-after': '3600' }, '', 3600],
      [429, { 'retry-after': '3601' }, '', 3601], // aceito aqui; o teto de 1 h é da política de retry
      [429, { 'retry-after': '86401' }, '', undefined],
      [429, { 'retry-after': '-5' }, '', undefined],
      [429, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 GMT' }, '', 0], // HTTP-date já passada: tentar de novo agora
      [429, { 'retry-after': 'Wed, 21 Oct 2026 07:28:00 +0200' }, '', undefined],
      [429, { 'retry-after': 'soon' }, '', undefined],
      [429, { 'retry-after': '1e9' }, '', undefined],
      [429, {}, '{"retry_after": "10"}', undefined],
      [429, {}, '{"retry_after": 1e12}', undefined],
    ]

    for (const [status, headers, body, expected] of cases) {
      mock.restoreAll()
      respond(status, body || `secret ${TOKEN}`, headers)

      const outcome = await attemptDelivery('DISCORD', 'm')

      assert.equal(outcome.kind, 'TRANSIENT')
      assert.equal((outcome as { retryAfterSec?: number }).retryAfterSec, expected, `${JSON.stringify(headers)} ${body}`)
      assert.deepEqual(Object.keys(outcome).sort(), expected === undefined ? ['code', 'httpStatus', 'kind'] : ['code', 'httpStatus', 'kind', 'retryAfterSec'])
      assert.ok(!JSON.stringify(outcome).includes(TOKEN))
    }

    mock.restoreAll()
    respond(404, '', { 'retry-after': '30' })
    assert.equal((await attemptDelivery('DISCORD', 'm')).kind, 'PERMANENT', 'a permanent status is never softened by Retry-After')
  })
})
