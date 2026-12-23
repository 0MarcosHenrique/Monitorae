import assert from 'node:assert/strict'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { Writable } from 'node:stream'
import { after, before, describe, it } from 'node:test'
import axios, { AxiosError } from 'axios'
import Fastify from 'fastify'
import { deliverAlert } from '../src/services/alertNotifier'
import { runHealthCheck } from '../src/services/checker'
import { describeError, logSafeError, loggerRedactOptions, safeUrlLabel } from '../src/lib/safeLog'

// Credenciais FICTÍCIAS e identificáveis: nenhuma delas pode aparecer nos logs capturados.
const FAKE_TOKEN = 'FAKE-WEBHOOK-TOKEN-9f8e7d6c'
const FAKE_USER = 'fakeuser'
const FAKE_PASSWORD = 'FAKE-PASSWORD-1a2b3c'
const FAKE_BEARER = 'FAKE-BEARER-TOKEN-zz99'
const FAKE_TELEGRAM = '123456:FAKE-TELEGRAM-BOT-TOKEN'

const forbidden = [
  FAKE_TOKEN,
  FAKE_PASSWORD,
  FAKE_BEARER,
  FAKE_TELEGRAM,
  Buffer.from(`${FAKE_USER}:${FAKE_PASSWORD}`).toString('base64'),
]

const assertClean = (captured: string) => {
  for (const value of forbidden) {
    assert.ok(!captured.includes(value), `log leaked a sensitive value: ${value}`)
  }
}

const captureConsoleError = async (run: () => Promise<void>) => {
  const original = console.error
  const calls: unknown[][] = []

  console.error = (...args: unknown[]) => {
    calls.push(args)
  }

  try {
    await run()
  } finally {
    console.error = original
  }

  return JSON.stringify(calls, (_key, value) => (value instanceof Error ? { name: value.name, message: value.message, stack: value.stack, ...value } : value))
}

let server: Server
let baseUrl: string

before(async () => {
  server = createServer((_request, response) => {
    response.writeHead(500, { 'Content-Type': 'text/plain' })
    response.end('upstream failure')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe('describeError / safeUrlLabel', () => {
  it('describes axios errors without message, config, headers or url', async () => {
    const error = await axios
      .get(`${baseUrl}/bot${FAKE_TELEGRAM}/sendMessage`, { headers: { Authorization: `Bearer ${FAKE_BEARER}` }, auth: { username: FAKE_USER, password: FAKE_PASSWORD }, validateStatus: (s) => s < 400 })
      .then(() => null, (e: unknown) => e)

    assert.ok(error instanceof AxiosError)

    const info = describeError(error)

    assert.deepEqual(Object.keys(info).sort(), ['category', 'code', 'errorType', 'httpStatus'])
    assert.equal(info.category, 'http_response')
    assert.equal(info.httpStatus, 500)
    assertClean(JSON.stringify(info))
  })

  it('does not trust arbitrary error fields', () => {
    const hostile = Object.assign(new Error(`failed with ${FAKE_TOKEN}`), { name: `Evil ${FAKE_TOKEN}`, code: FAKE_TOKEN, config: { headers: { Authorization: FAKE_BEARER } } })

    assertClean(JSON.stringify(describeError(hostile)))
    assertClean(JSON.stringify(describeError(`${FAKE_TOKEN} as a string`)))
  })

  it('reduces URLs to protocol and host', () => {
    assert.equal(safeUrlLabel(`https://${FAKE_USER}:${FAKE_PASSWORD}@api.example.com:8443/v1/x?token=${FAKE_TOKEN}`), 'https://api.example.com:8443')
    assert.equal(safeUrlLabel('not a url'), '[invalid-url]')
  })
})

describe('alert delivery failures', () => {
  it('logs only safe fields when a webhook returns an error (credentials in URL and header)', async () => {
    process.env.DISCORD_WEBHOOK_URL = `http://${FAKE_USER}:${FAKE_PASSWORD}@${baseUrl.replace('http://', '')}/webhooks/${FAKE_TOKEN}`

    let sent = true
    const captured = await captureConsoleError(async () => {
      sent = await deliverAlert('DISCORD', 'message')
    })

    assert.equal(sent, false)
    assert.match(captured, /ALERT/)
    assert.match(captured, /DISCORD/)
    assert.match(captured, /http_response/)
    assert.match(captured, /500/)
    assertClean(captured)
    assert.ok(!captured.includes('/webhooks/'))
  })

  it('logs only safe fields on a connection failure', async () => {
    process.env.DISCORD_WEBHOOK_URL = `http://127.0.0.1:1/webhooks/${FAKE_TOKEN}`

    const captured = await captureConsoleError(async () => {
      await deliverAlert('DISCORD', 'message')
    })

    assert.match(captured, /network/)
    assertClean(captured)
    assert.ok(!captured.includes('127.0.0.1'), 'internal address leaked into the log')
  })

  it('logSafeError never prints the error object', async () => {
    const error = new AxiosError(`boom ${FAKE_TOKEN}`, 'ERR_BAD_REQUEST', { url: `https://api.telegram.org/bot${FAKE_TELEGRAM}/sendMessage`, headers: { Authorization: `Bearer ${FAKE_BEARER}` } } as never)

    const captured = await captureConsoleError(async () => logSafeError('TEST', error, { channel: 'TELEGRAM' }))

    assert.match(captured, /ERR_BAD_REQUEST/)
    assertClean(captured)
  })
})

describe('error messages returned for failed checks', () => {
  it('does not expose internal addresses or raw error messages', async () => {
    const result = await runHealthCheck({ url: 'http://127.0.0.1:1/health', method: 'GET', timeout: 2000, expectedStatus: [200] })

    assert.equal(result.isUp, false)
    assert.ok(result.errorMessage)
    assert.ok(!/127\.0\.0\.1|:1\b/.test(result.errorMessage), result.errorMessage)
  })
})

describe('HTTP request logging', () => {
  it('redacts Authorization and Cookie headers in Fastify logs', async () => {
    const lines: string[] = []
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(String(chunk))
        callback()
      },
    })
    const app = Fastify({
      logger: {
        stream,
        redact: loggerRedactOptions,
        serializers: { req: (request) => ({ method: request.method, url: request.url, headers: request.headers }) },
      },
    })

    app.get('/x', async () => ({ ok: true }))
    await app.inject({ method: 'GET', url: '/x', headers: { authorization: `Bearer ${FAKE_BEARER}`, cookie: `session=${FAKE_TOKEN}` } })
    await app.close()

    const output = lines.join('')

    assert.match(output, /\[REDACTED\]/)
    assertClean(output)
  })
})
