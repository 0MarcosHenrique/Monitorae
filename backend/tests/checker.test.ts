/**
 * runHealthCheck sobre o conector protegido (01C.3).
 *
 * REAL: sockets/HTTP/gzip em loopback e o conector de produção (`outboundHttp`) com a política pública estrita nos
 * testes de bloqueio. SIMULADO: DNS e a política "aceita só 127.0.0.1" dos testes de caminho feliz, instalados com
 * `mock.method(outboundHttp, 'request', ...)`. Nada acessa a internet, serviços internos ou metadata reais.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { after, afterEach, beforeEach, describe, it, mock } from 'node:test'
import zlib from 'node:zlib'
import { outboundHttp } from '../src/security/outboundHttp'
import { normalizeResponseBody, runHealthCheck, type CheckerOptions } from '../src/services/checker'
import { loopbackDialer, makeTestOutbound, startFixture, waitUntil, type DnsMap, type Fixture } from './helpers/publicDestinations'

const fixtures: Fixture[] = []
const serve = async (handler: Parameters<typeof startFixture>[0]) => {
  const fixture = await startFixture(handler)

  fixtures.push(fixture)

  return fixture
}

const NAMES = ['public.example.com', 'other.example.com']
const localDns: DnsMap = Object.fromEntries(NAMES.map((name) => [name, ['127.0.0.1']]))
const SECRET = 'SUPERSECRET-4c1d'

/** Instala o cliente de TESTE no lugar do conector de produção (só dentro do teste). */
const installTestClient = (map: DnsMap = localDns, publicDialer = false) => {
  const { client, resolved } = makeTestOutbound(map, publicDialer ? { dialer: loopbackDialer } : {})

  mock.method(outboundHttp, 'request', client.request)

  return resolved
}

const check = (overrides: Partial<CheckerOptions> & { url: string }) =>
  runHealthCheck({ method: 'GET', timeout: 3000, expectedStatus: [200], ...overrides })

after(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.close()))
})

describe('runHealthCheck on the protected connector', () => {
  beforeEach(() => installTestClient())
  afterEach(() => mock.restoreAll())

  it('1. GET to a public destination: UP, status, latency and body', async () => {
    const fx = await serve((req, res) => (res.writeHead(200, { 'Content-Type': 'application/json' }), res.end(JSON.stringify({ status: 'ready' }))))
    const result = await check({ url: `http://public.example.com:${fx.port}/ok`, expectedBodyContains: 'ready' })

    assert.equal(result.isUp, true)
    assert.equal(result.statusCode, 200)
    assert.equal(result.errorMessage, null)
    assert.equal(result.responseBody, '{"status":"ready"}')
    assert.ok(result.latency > 0 && result.latency < 3000)
  })

  it('marks an endpoint as down when body validation fails', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('{"status":"ready"}')))
    const result = await check({ url: `http://public.example.com:${fx.port}/`, expectedBodyContains: 'missing-text' })

    assert.equal(result.isUp, false)
    assert.equal(result.statusCode, 200)
    assert.match(result.errorMessage ?? '', /missing-text/)
  })

  it('2. POST/PUT/PATCH/DELETE send method, JSON body and headers; bodies of GET are not sent', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = await check({ url: `http://public.example.com:${fx.port}/${method}`, method, body: { name: 'x', n: 1 }, headers: { 'X-Custom': 'v' } })

      assert.equal(result.isUp, true, method)
    }

    for (const hit of fx.hits) {
      assert.equal(hit.url.slice(1), hit.method)
      assert.equal(hit.body, '{"name":"x","n":1}')
      assert.equal(hit.headers['content-type'], 'application/json')
      assert.equal(hit.headers['x-custom'], 'v')
    }

    fx.hits.length = 0
    await check({ url: `http://public.example.com:${fx.port}/g`, method: 'GET', body: { ignored: true } })
    assert.deepEqual([fx.hits[0]?.method, fx.hits[0]?.body], ['GET', ''])
  })

  it('string bodies are sent as-is (form-urlencoded by default) and a user Content-Type wins', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))

    await check({ url: `http://public.example.com:${fx.port}/a`, method: 'POST', body: 'a=1&b=2' })
    await check({ url: `http://public.example.com:${fx.port}/b`, method: 'POST', body: '<x/>', headers: { 'content-type': 'application/xml' } })

    assert.deepEqual([fx.hits[0]?.body, fx.hits[0]?.headers['content-type']], ['a=1&b=2', 'application/x-www-form-urlencoded'])
    assert.deepEqual([fx.hits[1]?.body, fx.hits[1]?.headers['content-type']], ['<x/>', 'application/xml'])
  })

  it('3. expected and unexpected statuses decide UP/DOWN', async () => {
    const fx = await serve((req, res) => (res.writeHead(Number((req.url ?? '').slice(1)) || 200), res.end('x')))
    const url = (status: number) => `http://public.example.com:${fx.port}/${status}`

    assert.equal((await check({ url: url(500), expectedStatus: [500] })).isUp, true)
    assert.equal((await check({ url: url(201), expectedStatus: [200, 201] })).isUp, true)

    const down = await check({ url: url(404), expectedStatus: [200] })

    assert.deepEqual([down.isUp, down.statusCode, down.errorMessage], [false, 404, null])
    assert.equal((await check({ url: url(503), expectedStatus: [200] })).statusCode, 503)
  })

  it('4. expectedBodyContains is only evaluated for an expected status', async () => {
    const fx = await serve((req, res) => (res.writeHead(500), res.end('needle')))
    const result = await check({ url: `http://public.example.com:${fx.port}/`, expectedStatus: [200], expectedBodyContains: 'needle' })

    assert.equal(result.isUp, false)
    assert.equal(result.errorMessage, null)
  })

  it('5. empty responses: 204 and 200 without body → responseBody null', async () => {
    const fx = await serve((req, res) => (req.url === '/204' ? (res.writeHead(204), res.end()) : (res.writeHead(200), res.end())))

    assert.deepEqual(await check({ url: `http://public.example.com:${fx.port}/204`, expectedStatus: [204] }).then((r) => [r.isUp, r.responseBody]), [true, null])
    assert.deepEqual(await check({ url: `http://public.example.com:${fx.port}/empty` }).then((r) => [r.isUp, r.responseBody]), [true, null])
  })

  it('6. responseBody keeps the legacy shape: JSON compacted, text raw, falsy JSON → null, capped at 1000 chars', async () => {
    assert.equal(normalizeResponseBody('{ "a": 1,\n "b": [1, 2] }'), '{"a":1,"b":[1,2]}')
    assert.equal(normalizeResponseBody('plain text'), 'plain text')
    assert.equal(normalizeResponseBody('123'), '123')
    assert.equal(normalizeResponseBody('"quoted"'), 'quoted')
    for (const falsy of ['', '0', 'false', 'null', '""']) assert.equal(normalizeResponseBody(falsy), null, falsy)
    assert.equal(normalizeResponseBody('x'.repeat(5000))?.length, 1000)
    assert.equal(normalizeResponseBody(JSON.stringify({ k: 'y'.repeat(5000) }))?.length, 1000)

    const fx = await serve((req, res) => (res.writeHead(200), res.end(`<html>${'z'.repeat(3000)}</html>`)))
    const result = await check({ url: `http://public.example.com:${fx.port}/` })

    assert.equal(result.responseBody?.length, 1000)
    assert.ok(result.responseBody?.startsWith('<html>'))
  })

  it('7. legitimate headers and authentication reach the monitored origin; default Accept and numeric header values work', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))

    await check({ url: `http://public.example.com:${fx.port}/`, headers: { Authorization: 'Bearer abc', 'X-Num': 5, 'X-Flag': true } })
    await check({ url: `http://public.example.com:${fx.port}/`, headers: { accept: 'text/csv' } })

    assert.equal(fx.hits[0]?.headers.authorization, 'Bearer abc')
    assert.equal(fx.hits[0]?.headers['x-num'], '5')
    assert.equal(fx.hits[0]?.headers['x-flag'], 'true')
    assert.equal(fx.hits[0]?.headers.accept, 'application/json, text/plain, */*')
    assert.equal(fx.hits[1]?.headers.accept, 'text/csv')
    assert.match(fx.hits[0]?.headers['user-agent'] ?? '', /^Monitorae/)
  })

  it('headers that could steer transport or proxies make the check DOWN without connecting; invalid header values too', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))

    for (const headers of [{ Host: 'evil' }, { 'X-Forwarded-For': '1.1.1.1' }, { 'Proxy-Authorization': 'x' }]) {
      const result = await check({ url: `http://public.example.com:${fx.port}/`, headers })

      assert.equal(result.isUp, false)
      assert.match(result.errorMessage ?? '', /Header não permitido/)
    }

    assert.match((await check({ url: `http://public.example.com:${fx.port}/`, headers: { 'X-A': { nested: true } } })).errorMessage ?? '', /inválida/)
    assert.equal(fx.connections, 0)
  })

  it('8. timeout is a TOTAL deadline: a server that drips forever and one that never answers both time out', async () => {
    const dripping = await serve((req, res) => {
      res.writeHead(200)

      const timer = setInterval(() => res.write('x'), 30)

      res.on('close', () => clearInterval(timer))
    })
    const silent = await serve(() => undefined)

    for (const fx of [dripping, silent]) {
      const started = Date.now()
      const result = await check({ url: `http://public.example.com:${fx.port}/`, timeout: 400 })

      assert.equal(result.isUp, false)
      assert.equal(result.statusCode, null)
      assert.equal(result.errorMessage, 'Timeout após 400ms')
      assert.ok(Date.now() - started < 1500)
    }

    await waitUntil(() => dripping.closedSockets >= 1 && silent.closedSockets >= 1)
  })

  it('9. a safe redirect is followed and the final status decides', async () => {
    const fx = await serve((req, res, f) => (req.url === '/old' ? (res.writeHead(301, { location: `http://other.example.com:${f.port}/new` }), res.end()) : (res.writeHead(200), res.end('moved'))))
    const result = await check({ url: `http://public.example.com:${fx.port}/old`, expectedBodyContains: 'moved' })

    assert.deepEqual([result.isUp, result.statusCode], [true, 200])
  })

  it('10. a redirect to a blocked destination makes the check DOWN with a sanitized message, without touching it', async () => {
    const internal = await serve((req, res) => (res.writeHead(200), res.end(`internal ${SECRET}`)))
    const origin = await serve((req, res) => {
      const target = decodeURIComponent((req.url ?? '').slice(1)).replace('PORT', String(internal.port))

      res.writeHead(302, { location: target })
      res.end()
    })
    const targets = [`http://127.0.0.1:PORT/`, 'http://[::1]:PORT/', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/', 'http://100.100.100.200/', 'http://private.example.com:PORT/', 'ftp://other.example.com/']

    mock.restoreAll()
    installTestClient({ ...localDns, 'private.example.com': ['10.0.0.5'] })

    for (const method of ['GET', 'POST', 'DELETE']) {
      for (const target of targets) {
        const result = await check({ url: `http://public.example.com:${origin.port}/${encodeURIComponent(target)}`, method, body: method === 'GET' ? undefined : { a: 1 } })

        assert.equal(result.isUp, false, `${method} ${target}`)
        assert.equal(result.statusCode, null)
        assert.equal(result.responseBody, null)
        // 302 com DELETE mantém método e corpo; para outra origem o corpo não é encaminhado (barrado antes do DNS)
        const expected = method === 'DELETE' ? /^(Destino não permitido pela política de segurança|Redirecionamento não permitido)$/ : /^Destino não permitido pela política de segurança$/

        assert.match(result.errorMessage ?? '', expected, `${method} ${target}`)
      }
    }

    assert.equal(internal.connections, 0)
  })

  it('11. mixed DNS answers fail closed and DNS rebinding cannot swap the address after validation', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))

    mock.restoreAll()

    const resolved = installTestClient({
      ...localDns,
      'mixed.example.com': ['127.0.0.1', '10.0.0.5'],
      'mixed6.example.com': ['127.0.0.1', 'fd00::1'],
      'rebind.example.com': (call) => (call === 1 ? ['127.0.0.1'] : ['169.254.169.254']),
    })

    for (const host of ['mixed.example.com', 'mixed6.example.com']) {
      const result = await check({ url: `http://${host}:${fx.port}/` })

      assert.equal(result.errorMessage, 'Destino não permitido pela política de segurança', host)
    }

    assert.equal(fx.connections, 0)
    assert.equal((await check({ url: `http://rebind.example.com:${fx.port}/` })).isUp, true)
    assert.equal(resolved.filter((name) => name === 'rebind.example.com').length, 1)
    assert.equal((await check({ url: `http://rebind.example.com:${fx.port}/` })).isUp, false)
    assert.equal(fx.connections, 1)
  })

  it('13. public IPv4 and IPv6 literals are accepted by the policy (simulated network), including through a redirect', async () => {
    const fx = await serve((req, res, f) => {
      if (req.url === '/to6') {
        res.writeHead(302, { location: `http://[2606:4700:4700::1111]:${f.port}/v6` })
        res.end()
      } else {
        res.writeHead(200)
        res.end('ok')
      }
    })

    mock.restoreAll()
    installTestClient(localDns, true)

    for (const host of ['93.184.216.34', '[2606:4700:4700::1111]', '[2001:4860:4860::8888]', '8.8.8.8', '1.1.1.1']) {
      assert.equal((await check({ url: `http://${host}:${fx.port}/` })).isUp, true, host)
    }

    assert.equal(fx.hits.at(-1)?.headers.host, `1.1.1.1:${fx.port}`)

    const redirected = await check({ url: `http://8.8.8.8:${fx.port}/to6` })

    assert.deepEqual([redirected.isUp, fx.hits.at(-1)?.url, fx.hits.at(-1)?.headers.host], [true, '/v6', `[2606:4700:4700::1111]:${fx.port}`])
  })

  it('14. a response far above the limit does not fail the check: reading stops at the limit, the socket is closed, status and prefix are kept', async () => {
    let sent = 0
    const fx = await serve((req, res) => {
      res.writeHead(200)

      const pump = () => {
        while (sent < 200 * 1024 * 1024) {
          sent += 65536

          if (!res.write(Buffer.alloc(65536, 65))) return void res.once('drain', pump)
        }
      }

      pump()
    })
    const result = await check({ url: `http://public.example.com:${fx.port}/`, timeout: 5000, expectedBodyContains: 'AAAA' })

    assert.deepEqual([result.isUp, result.statusCode, result.responseBody?.length], [true, 200, 1000])
    await waitUntil(() => fx.closedSockets >= 1)
    assert.ok(sent < 100 * 1024 * 1024)
  })

  it('15. a compression bomb is cut at the decompressed limit and does not exhaust memory or time', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(256 * 1024 * 1024))
    const fx = await serve((req, res) => (res.writeHead(200, { 'content-encoding': 'gzip' }), res.end(bomb)))
    const before = process.memoryUsage().rss
    const started = Date.now()
    const result = await check({ url: `http://public.example.com:${fx.port}/`, timeout: 5000 })

    assert.equal(result.statusCode, 200)
    assert.ok(Date.now() - started < 4000)
    assert.ok(process.memoryUsage().rss - before < 150 * 1024 * 1024)
    await waitUntil(() => fx.closedSockets >= 1)
  })

  it('15. expectedBodyContains with truncated bodies: found near the start → UP; beyond the read limit → DOWN and says the body was truncated', async () => {
    const fx = await serve((req, res) => {
      res.writeHead(200)
      res.write(req.url === '/start' ? 'needle-at-start' : '')
      res.end(`${'A'.repeat(2 * 1024 * 1024)}needle-at-end`)
    })
    const found = await check({ url: `http://public.example.com:${fx.port}/start`, expectedBodyContains: 'needle-at-start', timeout: 5000 })
    const missing = await check({ url: `http://public.example.com:${fx.port}/end`, expectedBodyContains: 'needle-at-end', timeout: 5000 })

    assert.deepEqual([found.isUp, found.errorMessage], [true, null])
    assert.deepEqual([missing.isUp, missing.statusCode], [false, 200])
    assert.match(missing.errorMessage ?? '', /não contém: "needle-at-end" \(resposta truncada/)

    const small = await serve((req, res) => (res.writeHead(200), res.end('short body without it')))
    const plain = await check({ url: `http://public.example.com:${small.port}/`, expectedBodyContains: 'needle' })

    assert.doesNotMatch(plain.errorMessage ?? '', /truncada/)
  })

  it('timeout is clamped to the 30 s ceiling for legacy monitors, and a missing/invalid timeout falls back to the connector default', async () => {
    const seen: (number | undefined)[] = []

    mock.method(outboundHttp, 'request', async (request: { limits?: { deadlineMs?: number } }) => {
      seen.push(request.limits?.deadlineMs)

      return { status: 200, headers: {}, body: Buffer.from('ok') } as never
    })

    for (const timeout of [86_400_000, 5000, 0, Number.NaN, -3]) await check({ url: 'https://api.example.com/', timeout })

    assert.deepEqual(seen, [30_000, 5000, undefined, undefined, undefined])
  })

  it('compressed bodies are decoded transparently for expectedBodyContains', async () => {
    const fx = await serve((req, res) => (res.writeHead(200, { 'content-encoding': 'gzip' }), res.end(zlib.gzipSync('{"status":"ready"}'))))

    assert.equal((await check({ url: `http://public.example.com:${fx.port}/`, expectedBodyContains: 'ready' })).isUp, true)
  })

  it('16. failures produce fixed messages with no URL, address, port, header or secret', async () => {
    const closed = await serve((req, res) => res.end())
    const closedPort = closed.port

    await closed.close()
    mock.restoreAll()
    installTestClient({ ...localDns, 'dnsfail.example.com': () => { throw new Error(`boom ${SECRET} 10.9.8.7`) } })

    const headers = { Authorization: `Bearer ${SECRET}` }
    const results = await Promise.all([
      check({ url: `http://public.example.com:${closedPort}/?token=${SECRET}`, headers }),
      check({ url: `http://dnsfail.example.com:${closedPort}/?token=${SECRET}`, headers }),
      check({ url: `http://127.0.0.1:${closedPort}/?token=${SECRET}`, headers }),
      check({ url: `http://user:${SECRET}@public.example.com:${closedPort}/`, headers }),
      check({ url: `http://public.example.com:${closedPort}/`, headers: { Host: SECRET } }),
      check({ url: `ftp://public.example.com/?token=${SECRET}`, headers }),
    ])

    assert.deepEqual(results.map((result) => result.errorMessage), [
      'Erro de conexão', 'DNS não resolveu', 'Destino não permitido pela política de segurança', 'Destino não permitido pela política de segurança',
      'Header não permitido na configuração do monitor', 'Destino não permitido pela política de segurança',
    ])

    for (const result of results) {
      const text = JSON.stringify(result)

      for (const leak of [SECRET, '127.0.0.1', '10.9.8.7', String(closedPort), 'public.example.com']) assert.ok(!text.includes(leak), `leaks ${leak}`)
    }
  })
})

describe('runHealthCheck with the PRODUCTION connector (no test client installed)', () => {
  it('12. loopback, private, metadata, link-local, IPv6 and odd notations are DOWN at execution time, even for stored URLs, with no connection', async () => {
    const fx = await serve((req, res) => (res.writeHead(200), res.end('internal-data')))
    const urls = [
      `http://127.0.0.1:${fx.port}/`, `http://localhost:${fx.port}/`, `http://[::1]:${fx.port}/`, `http://[::ffff:127.0.0.1]:${fx.port}/`, `http://2130706433:${fx.port}/`,
      `http://0x7f.0.0.1:${fx.port}/`, `http://127.1:${fx.port}/`, `http://0.0.0.0:${fx.port}/`, 'http://10.0.0.1/', 'http://172.16.5.4/', 'http://192.168.0.1/',
      'http://169.254.169.254/latest/meta-data/', 'http://100.100.100.200/', 'http://[fd00::1]/', 'http://[fe80::1]/', 'http://metadata.google.internal/',
      'http://redis:6379/', 'http://backend:3001/api/auth/csrf', 'http://example.com:6379/', 'file:///etc/passwd', 'ftp://example.com/', 'http://u:p@example.com/',
    ]

    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      for (const url of urls) {
        const result = await runHealthCheck({ url, method, timeout: 2000, expectedStatus: [200], body: method === 'GET' ? undefined : { a: 1 }, headers: { Authorization: `Bearer ${SECRET}` } })

        assert.equal(result.isUp, false, `${method} ${url}`)
        assert.equal(result.statusCode, null)
        assert.equal(result.errorMessage, 'Destino não permitido pela política de segurança', url)
        assert.ok(!JSON.stringify(result).includes('internal-data'))
      }
    }

    assert.equal(fx.connections, 0)
  })
})

describe('no path around the connector', () => {
  const srcDir = path.join(__dirname, '..', 'src')
  const code = (file: string) => fs.readFileSync(path.join(srcDir, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

  it('checker.ts imports no HTTP client and calls only outboundHttp.request', () => {
    const text = code('services/checker.ts')

    assert.ok(!/from ['"](axios|node:http|node:https|http|https|node:net|net|node:tls|tls|undici)['"]/.test(text))
    assert.ok(!/\bfetch\(|XMLHttpRequest|require\(/.test(text))
    assert.ok(/outboundHttp\.request\(/.test(text))
    assert.ok(!/process\.env/.test(text))
  })

  it('the health-check execution paths (runner, worker, route) reach the network only through runHealthCheck', () => {
    for (const file of ['services/healthCheckRunner.ts', 'workers/healthCheckProcessor.ts', 'workers/scheduler.ts']) {
      assert.ok(!/axios|node:https?|from ['"]https?['"]|\bfetch\(/.test(code(file)), file)
    }

    assert.ok(/runHealthCheck/.test(code('services/healthCheckRunner.ts')))
  })
})
