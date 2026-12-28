/**
 * Conector HTTP protegido (01C.2).
 *
 * O que é REAL: sockets TCP, parser HTTP, TLS (certificados descartáveis gerados com openssl), gzip/brotli, timers,
 * abort, a política de destinos e o conector de produção (`outboundHttp`).
 * O que é SIMULADO: o DNS (resolvedor injetado) e a política de endereços dos testes, que aceita SOMENTE 127.0.0.1
 * para poder falar com servidores locais; qualquer outro endereço usa a política real. Nenhum teste acessa a internet,
 * serviços internos ou metadata reais.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import dns from 'node:dns'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it, mock } from 'node:test'
import zlib from 'node:zlib'
import { BLOCKED_PORTS, validateDestinationUrl, validateResolvedAddresses } from '../src/security/destinationPolicy'
import { createOutboundHttp, isSameOrigin, outboundHttp, OutboundHttpError, type OutboundErrorCode, type OutboundHttpDeps } from '../src/security/outboundHttp'
import { runHealthCheck } from '../src/services/checker'

// ───────────── infraestrutura de teste ─────────────

type Hit = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string; remote: string | undefined }
type Fixture = { port: number; hits: Hit[]; connections: number; closedSockets: number; server: http.Server | https.Server; close: () => Promise<void> }
type Handler = (req: http.IncomingMessage, res: http.ServerResponse, fixture: Fixture, body: string) => void

const fixtures: Fixture[] = []

const listen = async (server: http.Server | https.Server): Promise<number> => {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject)
        resolve()
      })
    })

    const port = (server.address() as net.AddressInfo).port

    if (port >= 1024 && !BLOCKED_PORTS.has(port)) return port

    await new Promise((resolve) => server.close(resolve))
  }

  throw new Error('no usable port')
}

const startServer = async (handler: Handler, tlsOptions?: https.ServerOptions): Promise<Fixture> => {
  const sockets = new Set<net.Socket>()
  const fixture = { hits: [], connections: 0, closedSockets: 0 } as unknown as Fixture
  const onRequest: http.RequestListener = (req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')

      fixture.hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body, remote: req.socket.remoteAddress })
      handler(req, res, fixture, body)
    })
  }
  const server = tlsOptions ? https.createServer(tlsOptions, onRequest) : http.createServer(onRequest)

  server.on(tlsOptions ? 'secureConnection' : 'connection', (socket: net.Socket) => {
    fixture.connections += 1
    sockets.add(socket)
    socket.on('close', () => {
      fixture.closedSockets += 1
      sockets.delete(socket)
    })
    socket.on('error', () => undefined)
  })
  fixture.server = server
  fixture.port = await listen(server)
  fixture.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
    })
  fixtures.push(fixture)

  return fixture
}

const waitFor = async (condition: () => boolean, timeoutMs = 3000) => {
  const started = Date.now()

  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out')

    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

type DnsMap = Record<string, string[] | ((call: number) => string[] | Promise<string[]>)>

const makeResolver = (map: DnsMap) => {
  const calls: string[] = []
  const resolver: OutboundHttpDeps['resolver'] = async (hostname) => {
    calls.push(hostname)
    const entry = map[hostname]

    if (entry === undefined) throw new Error(`ENOTFOUND ${hostname}`)

    return typeof entry === 'function' ? entry(calls.filter((name) => name === hostname).length) : entry
  }

  return { resolver, calls }
}

/** Política de endereços DOS TESTES: 127.0.0.1 é aceito; todo o resto cai na política pública real. */
const testAddressPolicy: OutboundHttpDeps['addressPolicy'] = (addresses) =>
  addresses.length > 0 && addresses.every((address) => address === '127.0.0.1')
    ? { allowed: true, addresses: [...addresses] }
    : validateResolvedAddresses(addresses)

const NAMES = ['public.example.com', 'other.example.com', 'third.example.com', 'wrong.example.com']
const allLocal: DnsMap = Object.fromEntries(NAMES.map((name) => [name, ['127.0.0.1']]))

const makeClient = (map: DnsMap = allLocal, extra: Partial<OutboundHttpDeps> = {}) => {
  const { resolver, calls } = makeResolver(map)

  return { client: createOutboundHttp({ resolver, addressPolicy: testAddressPolicy, ...extra }), calls }
}

const rejection = async (promise: Promise<unknown>): Promise<OutboundHttpError> => {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof OutboundHttpError, `expected OutboundHttpError, got ${String(error)}`)

    return error
  }

  assert.fail('expected rejection')
}

const expectCode = async (promise: Promise<unknown>, code: OutboundErrorCode) => {
  const error = await rejection(promise)

  assert.equal(error.code, code, `${error.code}: ${error.message}`)

  return error
}

// certificados TLS descartáveis (openssl); sem openssl, só os testes TLS são pulados
const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'monitorae-outbound-'))
const makeCert = (name: string, san: string) => {
  const key = path.join(certDir, `${name}.key`)
  const cert = path.join(certDir, `${name}.crt`)

  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', `/CN=${san}`, '-addext', `subjectAltName=DNS:${san}`], { stdio: 'pipe' })

  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) }
}

let goodCert: { key: Buffer; cert: Buffer } | undefined

try {
  goodCert = makeCert('good', 'public.example.com')
} catch {
  goodCert = undefined
}

const tlsSkip = goodCert ? false : 'openssl not available'

const ok = (res: http.ServerResponse, text = 'ok') => {
  res.writeHead(200, { 'content-type': 'text/plain' })
  res.end(text)
}
const redirectTo = (res: http.ServerResponse, status: number, location: string) => {
  res.writeHead(status, { location })
  res.end()
}

after(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.close()))
  fs.rmSync(certDir, { recursive: true, force: true })
})

// ───────────── 1. caminho feliz, endereço efetivo, DNS ─────────────

describe('outbound HTTP: happy path and connection guarantees', () => {
  it('1. allows a "public" HTTP destination (simulated DNS → real socket) and returns the response', async () => {
    const fx = await startServer((req, res) => ok(res, 'hello'))
    const { client } = makeClient()
    const response = await client.request({ url: `http://public.example.com:${fx.port}/health?x=1` })

    assert.equal(response.status, 200)
    assert.equal(response.body.toString(), 'hello')
    assert.equal(response.redirects, 0)
    assert.equal(response.remoteAddress, '127.0.0.1')
    assert.equal(response.url, `http://public.example.com:${fx.port}/health?x=1`)
    assert.equal(fx.hits[0]?.url, '/health?x=1')
  })

  it('sends the ORIGINAL hostname (with port) in Host and never the IP', async () => {
    const fx = await startServer((req, res) => ok(res))
    const { client } = makeClient()

    await client.request({ url: `http://public.example.com:${fx.port}/` })

    assert.equal(fx.hits[0]?.headers.host, `public.example.com:${fx.port}`)
  })

  it('resolves exactly once per hop and the real connection never invokes dns.lookup (connects to the validated IP only)', async () => {
    const fx = await startServer((req, res) => ok(res))
    const lookup = mock.method(dns, 'lookup')
    const { client, calls } = makeClient()

    try {
      await client.request({ url: `http://public.example.com:${fx.port}/` })
    } finally {
      lookup.mock.restore()
    }

    assert.equal(calls.length, 1)
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(fx.hits[0]?.remote, '127.0.0.1')
  })

  it('6. DNS rebinding: the answer used for validation is the one used to connect; a later malicious answer cannot redirect it', async () => {
    const fx = await startServer((req, res) => ok(res))
    const { client, calls } = makeClient({ ...allLocal, 'public.example.com': (call) => (call === 1 ? ['127.0.0.1'] : ['10.0.0.5']) })

    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/` })).status, 200)
    assert.equal(calls.length, 1, 'no second resolution inside a request')

    const second = await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'DNS_BLOCKED')

    assert.equal(second.reason, 'private')
    assert.equal(fx.hits.length, 1, 'the second request never reached the server')
  })

  it('18. verifies the REAL remote address of the socket before sending anything (mismatch → no request is written)', async () => {
    const fx = await startServer((req, res) => ok(res))
    const dialer: OutboundHttpDeps['dialer'] = (_address, port) =>
      new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port })

        socket.once('error', reject)
        socket.once('connect', () => {
          Object.defineProperty(socket, 'remoteAddress', { get: () => '10.9.9.9' })
          resolve(socket)
        })
      })
    const { client } = makeClient(allLocal, { dialer })

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'REMOTE_ADDRESS_MISMATCH')
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(fx.hits.length, 0)
    await waitFor(() => fx.closedSockets >= 1)
  })

  it('accepts ::ffff:-prefixed remote addresses reported by dual-stack sockets for the approved IPv4', async () => {
    const fx = await startServer((req, res) => ok(res))
    const dialer: OutboundHttpDeps['dialer'] = (_address, port) =>
      new Promise((resolve, reject) => {
        const socket = net.createConnection({ host: '127.0.0.1', port })

        socket.once('error', reject)
        socket.once('connect', () => {
          Object.defineProperty(socket, 'remoteAddress', { get: () => '::ffff:127.0.0.1' })
          resolve(socket)
        })
      })
    const { client } = makeClient(allLocal, { dialer })

    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/` })).status, 200)
  })

  it('5. blocks loopback/private/metadata/IPv6/IPv4-mapped literals with the PRODUCTION connector, without opening any connection', async () => {
    const fx = await startServer((req, res) => ok(res))
    const urls = [
      `http://127.0.0.1:${fx.port}/`, `http://[::1]:${fx.port}/`, `http://[::ffff:127.0.0.1]:${fx.port}/`, `http://[::ffff:7f00:1]:${fx.port}/`,
      'http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://169.254.169.254/latest/meta-data/', 'http://100.100.100.200/',
      'http://[fd00::1]/', 'http://[fe80::1]/', 'http://0.0.0.0/', `http://localhost:${fx.port}/`, `http://2130706433:${fx.port}/`,
      `http://0x7f.1:${fx.port}/`, `http://127.1:${fx.port}/`, 'http://metadata.google.internal/', 'http://redis:6379/', 'ftp://example.com/',
      'file:///etc/passwd', 'gopher://example.com/', 'http://u:p@example.com/',
    ]

    for (const url of urls) {
      const error = await rejection(outboundHttp.request({ url }))

      assert.equal(error.code, 'DESTINATION_BLOCKED', url)
      assert.ok(error.policyCode, url)
    }

    assert.equal(fx.connections, 0)
  })

  it('production connector: a name that resolves to a non-public address is refused by the real policy', async () => {
    const fx = await startServer((req, res) => ok(res))
    // sem resolvedor injetado: usa a política real; 127.0.0.1 só passa nos testes. Aqui o DNS real não é consultado
    // porque o literal já é bloqueado; o caso "nome → IP privado" é coberto com resolvedor falso abaixo.
    const strict = createOutboundHttp({ resolver: makeResolver({ 'public.example.com': ['127.0.0.1'] }).resolver, addressPolicy: validateResolvedAddresses })

    const error = await expectCode(strict.request({ url: `http://public.example.com:${fx.port}/` }), 'DNS_BLOCKED')

    assert.equal(error.reason, 'loopback')
    assert.equal(fx.connections, 0)
  })

  it('4/5. DNS answers with private, metadata, ULA, mapped or mixed addresses are refused as a whole, with no connection', async () => {
    const fx = await startServer((req, res) => ok(res))
    const answers: string[][] = [
      ['10.0.0.5'], ['169.254.169.254'], ['100.100.100.200'], ['fd00::1'], ['::1'], ['::ffff:127.0.0.1'], ['127.0.0.1', '10.0.0.5'],
      ['10.0.0.5', '127.0.0.1'], ['127.0.0.1', '::1'], ['127.0.0.1', '8.8.8.8x'], ['127.0.0.1', '169.254.169.254'], ['64:ff9b::7f00:1'],
    ]

    for (const answer of answers) {
      const { client } = makeClient({ 'public.example.com': answer })

      await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'DNS_BLOCKED')
    }

    assert.equal(fx.connections, 0)
  })

  it('19. DNS failures and an empty answer fail closed with a generic error', async () => {
    const { client } = makeClient({ 'empty.example.com': [] })
    const missing = await expectCode(client.request({ url: 'http://nxdomain-secret-name.example.com/' }), 'DNS_FAILED')
    const empty = await expectCode(client.request({ url: 'http://empty.example.com/' }), 'DNS_FAILED')

    assert.ok(!missing.message.includes('nxdomain'))
    assert.ok(!empty.message.includes('empty'))
  })

  it('19. unreachable network: connection refused → CONNECT_FAILED (no port or errno in the error)', async () => {
    const fx = await startServer((req, res) => ok(res))
    const port = fx.port

    await fx.close()

    const { client } = makeClient()
    const error = await expectCode(client.request({ url: `http://public.example.com:${port}/` }), 'CONNECT_FAILED')

    assert.ok(!JSON.stringify(error).includes(String(port)))
    assert.ok(!/ECONN|127\.0\.0\.1/.test(error.message + error.stack))
  })

  it('tries the next approved address when the first one refuses (all addresses are approved ones)', async () => {
    const fx = await startServer((req, res) => ok(res))
    const dialer: OutboundHttpDeps['dialer'] = (address, port, options) =>
      new Promise((resolve, reject) => {
        if (address === '127.0.0.2') return reject(new OutboundHttpError('CONNECT_FAILED'))

        const socket = net.createConnection({ host: address, port })

        options.signal.addEventListener('abort', () => socket.destroy(), { once: true })
        socket.once('error', reject)
        socket.once('connect', () => resolve(socket))
      })
    const policy: OutboundHttpDeps['addressPolicy'] = (addresses) => ({ allowed: true, addresses: [...addresses] })
    const { resolver } = makeResolver({ 'public.example.com': ['127.0.0.2', '127.0.0.1'] })
    const client = createOutboundHttp({ resolver, addressPolicy: policy, dialer })

    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/` })).remoteAddress, '127.0.0.1')
  })

  it('blocked ports are refused before any DNS or connection', async () => {
    const { client, calls } = makeClient()

    await expectCode(client.request({ url: 'http://public.example.com:6379/' }), 'DESTINATION_BLOCKED')
    assert.equal(calls.length, 0)
  })
})

// ───────────── proxies e reuso de conexão ─────────────

describe('outbound HTTP: proxies and connection reuse', () => {
  it('11. HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NODE_USE_ENV_PROXY cannot divert traffic (the proxy sees nothing)', async () => {
    const proxy = await startServer((req, res) => ok(res, 'proxy'))
    const fx = await startServer((req, res) => ok(res, 'direct'))
    const names = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NODE_USE_ENV_PROXY', 'NO_PROXY']
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]))

    try {
      for (const name of names) process.env[name] = `http://127.0.0.1:${proxy.port}`

      process.env.NODE_USE_ENV_PROXY = '1'
      process.env.NO_PROXY = ''

      const { client } = makeClient()
      const response = await client.request({ url: `http://public.example.com:${fx.port}/` })

      assert.equal(response.body.toString(), 'direct')
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name]
        else process.env[name] = saved[name]
      }
    }

    assert.equal(proxy.connections, 0)
    assert.equal(fx.hits.length, 1)
  })

  it('17. connections are never reused: one socket per request, Connection: close, and a later bad answer is honoured', async () => {
    const fx = await startServer((req, res) => ok(res))
    const { client } = makeClient({ ...allLocal, 'third.example.com': (call) => (call === 1 ? ['127.0.0.1'] : ['10.1.1.1']) })

    await client.request({ url: `http://public.example.com:${fx.port}/a` })
    await client.request({ url: `http://public.example.com:${fx.port}/b` })

    assert.equal(fx.connections, 2)
    assert.ok(fx.hits.every((hit) => hit.headers.connection === 'close'))

    await client.request({ url: `http://third.example.com:${fx.port}/` })
    await expectCode(client.request({ url: `http://third.example.com:${fx.port}/` }), 'DNS_BLOCKED')
    assert.equal(fx.hits.length, 3, 'no request rode on an earlier socket')
  })
})

// ───────────── TLS ─────────────

describe('outbound HTTP: TLS', () => {
  const tlsFixture = async () => {
    const seen: (string | false)[] = []
    const fx = await startServer((req, res) => ok(res, 'secure'), {
      key: goodCert?.key,
      cert: goodCert?.cert,
      SNICallback: (servername, callback) => {
        seen.push(servername)
        callback(null, undefined as never)
      },
    })

    return { fx, seen }
  }

  it('2. HTTPS with a trusted certificate for the ORIGINAL hostname works and SNI is the hostname', { skip: tlsSkip }, async () => {
    const { fx, seen } = await tlsFixture()
    const { client } = makeClient(allLocal, { tls: { ca: goodCert?.cert } })
    const response = await client.request({ url: `https://public.example.com:${fx.port}/` })

    assert.equal(response.body.toString(), 'secure')
    assert.equal(response.remoteAddress, '127.0.0.1')
    assert.deepEqual(seen, ['public.example.com'])
  })

  it('2. certificate that does not match the hostname is refused (verification is on and uses the hostname, not the IP)', { skip: tlsSkip }, async () => {
    const { fx } = await tlsFixture()
    const { client } = makeClient(allLocal, { tls: { ca: goodCert?.cert } })

    await expectCode(client.request({ url: `https://wrong.example.com:${fx.port}/` }), 'TLS_FAILED')
    assert.equal(fx.hits.length, 0)
  })

  it('2. untrusted certificate is refused when no extra CA is configured (default trust store)', { skip: tlsSkip }, async () => {
    const { fx } = await tlsFixture()
    const { client } = makeClient()

    await expectCode(client.request({ url: `https://public.example.com:${fx.port}/` }), 'TLS_FAILED')
    assert.equal(fx.hits.length, 0)
  })

  it('TLS to a plain-HTTP server fails as TLS_FAILED, not as a hang', { skip: tlsSkip }, async () => {
    const plain = await startServer((req, res) => ok(res))
    const { client } = makeClient(allLocal, { tls: { ca: goodCert?.cert } })

    await expectCode(client.request({ url: `https://public.example.com:${plain.port}/`, limits: { deadlineMs: 3000 } }), 'TLS_FAILED')
  })
})

// ───────────── redirects ─────────────

describe('outbound HTTP: redirects', () => {
  it('7. public → loopback / private / metadata / IPv6 / non-HTTP redirect targets are refused', async () => {
    const fx = await startServer((req, res, f) => {
      const target = decodeURIComponent((req.url ?? '').slice(1))

      redirectTo(res, 302, target.replace('PORT', String(f.port)))
    })
    const targets = [
      ['http://127.0.0.1:PORT/', 'loopback'], ['http://[::1]:PORT/', 'loopback'], ['http://169.254.169.254/latest/meta-data/', 'link-local'],
      ['http://10.0.0.1/', 'private'], ['http://[fd00::1]/', 'unique-local'], ['http://100.100.100.200/', 'shared-address-space'],
      ['http://2130706433:PORT/', undefined], ['http://localhost:PORT/', undefined],
    ] as const
    const { client } = makeClient()

    for (const [target, reason] of targets) {
      const error = await expectCode(client.request({ url: `http://public.example.com:${fx.port}/${encodeURIComponent(target)}` }), 'REDIRECT_BLOCKED')

      assert.equal(error.hop, 1)

      if (reason) assert.equal(error.reason, reason, target)
    }

    for (const target of ['ftp://other.example.com/', 'file:///etc/passwd', 'gopher://other.example.com/', 'javascript:alert(1)', 'http://u:p@other.example.com/', 'http://other.example.com:6379/']) {
      await expectCode(client.request({ url: `http://public.example.com:${fx.port}/${encodeURIComponent(target)}` }), 'REDIRECT_BLOCKED')
    }

    assert.equal(fx.hits.length, 14)
  })

  it('7. redirect to a NAME that resolves to a private address is refused at DNS time (rebinding between hops)', async () => {
    const fx = await startServer((req, res, f) => redirectTo(res, 302, `http://private.example.com:${f.port}/`))
    const { client } = makeClient({ ...allLocal, 'private.example.com': ['10.0.0.5'] })
    const error = await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'DNS_BLOCKED')

    assert.equal(error.hop, 1)
    assert.equal(fx.hits.length, 1)
  })

  it('8. follows up to 3 redirects, refuses the 4th, and refuses loops', async () => {
    const fx = await startServer((req, res, f) => {
      const match = /^\/hop(\d+)$/.exec(req.url ?? '')

      if (match && Number(match[1]) < Number(req.headers['x-stop'] ?? 99)) {
        redirectTo(res, 302, `/hop${Number(match[1]) + 1}`)
      } else if (req.url === '/loopA') {
        redirectTo(res, 302, `http://other.example.com:${f.port}/loopB`)
      } else if (req.url === '/loopB') {
        redirectTo(res, 302, `http://public.example.com:${f.port}/loopA`)
      } else if (req.url === '/self') {
        redirectTo(res, 302, '/self')
      } else {
        ok(res, 'end')
      }
    })
    const { client } = makeClient()
    const base = `http://public.example.com:${fx.port}`

    const three = await client.request({ url: `${base}/hop0`, headers: { 'x-stop': '3' } })

    assert.equal(three.redirects, 3)
    assert.equal(three.url, `${base}/hop3`)
    await expectCode(client.request({ url: `${base}/hop0`, headers: { 'x-stop': '4' } }), 'TOO_MANY_REDIRECTS')
    await expectCode(client.request({ url: `${base}/loopA` }), 'REDIRECT_LOOP')
    await expectCode(client.request({ url: `${base}/self` }), 'REDIRECT_LOOP')
    assert.equal((await client.request({ url: `${base}/hop0`, headers: { 'x-stop': '2' }, limits: { maxRedirects: 2 } })).redirects, 2)
    await expectCode(client.request({ url: `${base}/hop0`, headers: { 'x-stop': '2' }, limits: { maxRedirects: 1 } }), 'TOO_MANY_REDIRECTS')
  })

  it('followRedirects:false returns the 3xx untouched and a 3xx without Location is a final response', async () => {
    const fx = await startServer((req, res, f) => (req.url === '/nolocation' ? (res.writeHead(302), res.end()) : redirectTo(res, 302, `http://other.example.com:${f.port}/x`)))
    const { client } = makeClient()
    const response = await client.request({ url: `http://public.example.com:${fx.port}/`, followRedirects: false })

    assert.equal(response.status, 302)
    assert.equal(response.headers.location, `http://other.example.com:${fx.port}/x`)
    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/nolocation` })).status, 302)
    assert.equal(fx.hits.length, 2)
  })

  it('9. NO user header is sent to a different origin (host or port), only the connector ones; all of them are kept on the same origin', async () => {
    const target = await startServer((req, res) => ok(res, 'target'))
    const origin = await startServer((req, res, f) => {
      if (req.url === '/same') redirectTo(res, 302, '/final')
      else if (req.url === '/final') ok(res)
      else if (req.url === '/port') redirectTo(res, 302, `http://public.example.com:${target.port}/`)
      else redirectTo(res, 302, `http://other.example.com:${target.port}/`)
    })
    const { client } = makeClient()
    const headers = {
      authorization: 'Bearer SECRET-TOKEN', Cookie: 'sid=SECRET', 'x-api-key': 'SECRET', 'X-Auth-Token': 'SECRET', 'x-session-id': 'SECRET', 'x-trace': 'was-kept-before-01C10',
    }

    await client.request({ url: `http://public.example.com:${origin.port}/same`, headers })
    assert.equal(origin.hits[1]?.headers.authorization, 'Bearer SECRET-TOKEN')
    assert.equal(origin.hits[1]?.headers.cookie, 'sid=SECRET')
    assert.equal(origin.hits[1]?.headers['x-trace'], 'was-kept-before-01C10')

    await client.request({ url: `http://public.example.com:${origin.port}/host`, headers })
    await client.request({ url: `http://public.example.com:${origin.port}/port`, headers })

    for (const hit of target.hits) {
      for (const name of ['authorization', 'cookie', 'x-api-key', 'x-auth-token', 'x-session-id', 'x-trace']) assert.equal(hit.headers[name], undefined, name)
    }

    assert.equal(target.hits.length, 2)
  })

  it('10. HTTPS → HTTP downgrade is refused; HTTP → HTTPS upgrade is allowed', { skip: tlsSkip }, async () => {
    const plain = await startServer((req, res) => ok(res, 'plain'))
    const secure = await startServer(
      (req, res) => (req.url === '/down' ? redirectTo(res, 302, `http://public.example.com:${plain.port}/`) : ok(res, 'secure')),
      { key: goodCert?.key, cert: goodCert?.cert },
    )
    const upgrading = await startServer((req, res) => redirectTo(res, 301, `https://public.example.com:${secure.port}/up`))
    const { client } = makeClient(allLocal, { tls: { ca: goodCert?.cert } })

    await expectCode(client.request({ url: `https://public.example.com:${secure.port}/down` }), 'REDIRECT_DOWNGRADE')
    assert.equal(plain.hits.length, 0)

    const response = await client.request({ url: `http://public.example.com:${upgrading.port}/` })

    assert.equal(response.body.toString(), 'secure')
    assert.equal(response.redirects, 1)
  })

  it('method/body semantics: 301/302 POST→GET, 303→GET, 307/308 keep method+body only on the same origin', async () => {
    const other = await startServer((req, res) => ok(res))
    const fx = await startServer((req, res) => {
      const status = Number((req.url ?? '').slice(1, 4))
      const crossOrigin = (req.url ?? '').endsWith('/x')

      if (/^\/\d{3}/.test(req.url ?? '') && req.url !== '/final') {
        redirectTo(res, status, crossOrigin ? `http://other.example.com:${other.port}/final` : '/final')
      } else {
        ok(res)
      }
    })
    const { client } = makeClient()
    const base = `http://public.example.com:${fx.port}`
    const post = (suffix: string) => client.request({ url: `${base}${suffix}`, method: 'POST', body: 'payload' })

    for (const status of [301, 302, 303]) {
      fx.hits.length = 0
      await post(`/${status}`)
      assert.deepEqual([fx.hits[1]?.method, fx.hits[1]?.body], ['GET', ''], String(status))
    }

    for (const status of [307, 308]) {
      fx.hits.length = 0
      await post(`/${status}`)
      assert.deepEqual([fx.hits[1]?.method, fx.hits[1]?.body], ['POST', 'payload'], String(status))
      await expectCode(post(`/${status}/x`), 'REDIRECT_BODY_BLOCKED')
    }

    assert.equal(other.hits.length, 0, 'the body never reached the other origin')

    const get = await client.request({ url: `${base}/307/x` })

    assert.equal(get.redirects, 1)
    assert.equal(other.hits.length, 1)
  })
})

// ───────────── limites de recurso ─────────────

describe('outbound HTTP: resource limits', () => {
  it('12. a huge streamed response is cut at the limit and the socket is closed', async () => {
    let sent = 0
    const fx = await startServer((req, res) => {
      res.writeHead(200)

      const pump = () => {
        while (sent < 200 * 1024 * 1024) {
          sent += 65536

          if (!res.write(Buffer.alloc(65536, 97))) return void res.once('drain', pump)
        }
      }

      pump()
    })
    const { client } = makeClient()
    const started = Date.now()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'RESPONSE_TOO_LARGE')
    assert.ok(Date.now() - started < 5000)
    await waitFor(() => fx.closedSockets >= 1)
    assert.ok(sent < 100 * 1024 * 1024, `server kept sending (${sent})`)
  })

  it('12. an honest Content-Length above the limit is refused before reading the body', async () => {
    const fx = await startServer((req, res) => {
      res.writeHead(200, { 'content-length': String(50 * 1024 * 1024) })
      res.write('x')
    })
    const { client } = makeClient()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'RESPONSE_TOO_LARGE')
    await waitFor(() => fx.closedSockets >= 1)
  })

  it('13. gzip / deflate / br bombs are cut at the DECOMPRESSED limit while the wire size is tiny', async () => {
    const zeros = Buffer.alloc(64 * 1024 * 1024)
    const encoders: Record<string, Buffer> = { gzip: zlib.gzipSync(zeros), deflate: zlib.deflateSync(zeros), br: zlib.brotliCompressSync(zeros, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } }) }
    const fx = await startServer((req, res) => {
      const encoding = (req.url ?? '').slice(1)

      res.writeHead(200, { 'content-encoding': encoding })
      res.end(encoders[encoding])
    })
    const { client } = makeClient()

    for (const encoding of Object.keys(encoders)) {
      assert.ok((encoders[encoding]?.length ?? 0) < 1024 * 1024, `${encoding} fixture should be small on the wire`)
      await expectCode(client.request({ url: `http://public.example.com:${fx.port}/${encoding}` }), 'DECODED_TOO_LARGE')
    }
  })

  it('legitimate compressed responses are decoded; counters report wire and decoded bytes', async () => {
    const text = JSON.stringify({ status: 'ok', items: Array.from({ length: 200 }, (_, index) => index) })
    const fx = await startServer((req, res) => {
      const encoding = (req.url ?? '').slice(1)
      const payload = encoding === 'gzip' ? zlib.gzipSync(text) : encoding === 'deflate' ? zlib.deflateSync(text) : encoding === 'br' ? zlib.brotliCompressSync(text) : Buffer.from(text)

      res.writeHead(200, encoding === 'identity' ? {} : { 'content-encoding': encoding })
      res.end(payload)
    })
    const { client } = makeClient()

    for (const encoding of ['identity', 'gzip', 'deflate', 'br']) {
      const response = await client.request({ url: `http://public.example.com:${fx.port}/${encoding}` })

      assert.equal(response.body.toString(), text, encoding)
      assert.equal(response.bytesDecoded, Buffer.byteLength(text))

      if (encoding === 'gzip') assert.ok(response.bytesOnWire < response.bytesDecoded)
    }
  })

  it('13. corrupted gzip and unsupported / stacked encodings are refused with specific codes', async () => {
    const fx = await startServer((req, res) => {
      const kind = (req.url ?? '').slice(1)

      if (kind === 'garbage') res.writeHead(200, { 'content-encoding': 'gzip' }), res.end('this is not gzip')
      else if (kind === 'truncated') res.writeHead(200, { 'content-encoding': 'gzip' }), res.end(zlib.gzipSync('hello world hello world').subarray(0, 12))
      else res.writeHead(200, { 'content-encoding': kind === 'stacked' ? 'gzip, br' : 'compress' }), res.end('x')
    })
    const { client } = makeClient()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/garbage` }), 'DECOMPRESSION_FAILED')
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/truncated` }), 'DECOMPRESSION_FAILED')
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/stacked` }), 'UNSUPPORTED_ENCODING')
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/compress` }), 'UNSUPPORTED_ENCODING')
  })

  it('response headers above the limit are refused', async () => {
    const fx = await startServer((req, res) => {
      res.writeHead(200, { 'x-big': 'a'.repeat(40_000) })
      res.end('x')
    })
    const { client } = makeClient()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/` }), 'HEADERS_TOO_LARGE')
    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/`, limits: { maxHeaderBytes: 64 * 1024 } })).status, 200)
  })

  it('14. a server that drips data forever is cut by the TOTAL deadline (not an idle timeout) and its socket is closed', async () => {
    const fx = await startServer((req, res) => {
      res.writeHead(200)

      const timer = setInterval(() => res.write('x'), 40)

      res.on('close', () => clearInterval(timer))
    })
    const { client } = makeClient()
    const started = Date.now()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, limits: { deadlineMs: 400 } }), 'TIMEOUT')
    assert.ok(Date.now() - started < 1500)
    await waitFor(() => fx.closedSockets >= 1)
  })

  it('14. a server that never answers (headers never arrive) hits the deadline', async () => {
    const fx = await startServer(() => undefined)
    const { client } = makeClient()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, limits: { deadlineMs: 300 } }), 'TIMEOUT')
    await waitFor(() => fx.closedSockets >= 1)
  })

  it('15. the deadline covers DNS (and aborts the resolver)', async () => {
    let resolverAborted = false
    const resolver: OutboundHttpDeps['resolver'] = (_name, signal) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(['127.0.0.1']), 1500)

        signal.addEventListener('abort', () => {
          resolverAborted = true
          clearTimeout(timer)
        })
      })
    const client = createOutboundHttp({ resolver, addressPolicy: testAddressPolicy })
    const started = Date.now()

    await expectCode(client.request({ url: 'http://public.example.com:5555/', limits: { deadlineMs: 150 } }), 'TIMEOUT')
    assert.ok(Date.now() - started < 900)
    assert.equal(resolverAborted, true)
  })

  it('15. the deadline covers the whole redirect chain, not each hop', async () => {
    const fx = await startServer((req, res) => {
      const step = Number((req.url ?? '').slice(1))

      setTimeout(() => (step < 3 ? redirectTo(res, 302, `/${step + 1}`) : ok(res)), 200)
    })
    const { client } = makeClient()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/0`, limits: { deadlineMs: 450 } }), 'TIMEOUT')
    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/0`, limits: { deadlineMs: 5000 } })).redirects, 3)
  })

  it('16. external cancellation during the body read aborts, closes the socket and is reported as ABORTED', async () => {
    const fx = await startServer((req, res) => {
      res.writeHead(200)

      const timer = setInterval(() => res.write('x'), 30)

      res.on('close', () => clearInterval(timer))
    })
    const { client } = makeClient()
    const controller = new AbortController()

    setTimeout(() => controller.abort(), 150)
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, signal: controller.signal, limits: { deadlineMs: 10_000 } }), 'ABORTED')
    await waitFor(() => fx.closedSockets >= 1)
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, signal: controller.signal }), 'ABORTED')
  })

  it('readBody:false returns status/headers and drops the connection without reading a huge or endless body', async () => {
    const fx = await startServer((req, res) => {
      res.writeHead(200, { 'content-length': String(500 * 1024 * 1024) })
      res.write('x')
    })
    const { client } = makeClient()
    const response = await client.request({ url: `http://public.example.com:${fx.port}/`, readBody: false })

    assert.equal(response.status, 200)
    assert.equal(response.body.length, 0)
    await waitFor(() => fx.closedSockets >= 1)
  })

  it('HEAD and 204/304 responses have no body to read', async () => {
    const fx = await startServer((req, res) => (req.method === 'HEAD' ? (res.writeHead(200, { 'content-length': '999' }), res.end()) : (res.writeHead(204), res.end())))
    const { client } = makeClient()

    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/`, method: 'HEAD' })).status, 200)
    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/`, method: 'GET' })).status, 204)
  })

  it('caller limits can only tighten the hard ceilings and invalid limits are refused', async () => {
    const fx = await startServer((req, res) => ok(res, 'x'.repeat(2000)))
    const { client } = makeClient()

    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, limits: { maxResponseBytes: 1000 } }), 'RESPONSE_TOO_LARGE')
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, limits: { deadlineMs: -1 } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url: `http://public.example.com:${fx.port}/`, limits: { deadlineMs: Number.NaN } }), 'INVALID_REQUEST')
    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/`, limits: { maxResponseBytes: 10 ** 12, deadlineMs: 10 ** 9 } })).status, 200)
  })
})

// ───────────── headers do usuário ─────────────

describe('outbound HTTP: request headers and body', () => {
  it('forwards ordinary headers and Authorization to the legitimate origin, with fixed transport headers', async () => {
    const fx = await startServer((req, res) => ok(res))
    const { client } = makeClient()

    await client.request({ url: `http://public.example.com:${fx.port}/`, method: 'POST', body: '{"a":1}', headers: { Authorization: 'Bearer abc', 'Content-Type': 'application/json', 'X-Custom': 'v' } })

    const hit = fx.hits[0]

    assert.equal(hit?.headers.authorization, 'Bearer abc')
    assert.equal(hit?.headers['content-type'], 'application/json')
    assert.equal(hit?.headers['x-custom'], 'v')
    assert.equal(hit?.headers['content-length'], '7')
    assert.equal(hit?.headers['accept-encoding'], 'gzip, deflate, br')
    assert.equal(hit?.headers.host, `public.example.com:${fx.port}`)
    assert.equal(hit?.body, '{"a":1}')
  })

  it('refuses headers that control transport, proxies or routing', async () => {
    const { client } = makeClient()
    const forbidden = [
      'Host', 'host', 'Connection', 'Content-Length', 'Transfer-Encoding', 'TE', 'Upgrade', 'Trailer', 'Keep-Alive', 'Expect', 'Accept-Encoding',
      'Content-Encoding', 'Proxy-Authorization', 'Proxy-Connection', 'X-Forwarded-For', 'X-Forwarded-Host', 'X-Forwarded-Proto', 'Forwarded', 'Via',
      'X-Real-IP', 'X-Original-URL', 'X-Rewrite-URL', 'X-HTTP-Method-Override', 'X-Envoy-Original-Dst-Host', ':authority',
    ]

    for (const name of forbidden) {
      await expectCode(client.request({ url: 'http://public.example.com:5555/', headers: { [name]: 'x' } }), 'HEADER_NOT_ALLOWED')
    }
  })

  it('refuses malformed headers, CRLF injection, duplicates and oversized sets, and invalid methods/bodies', async () => {
    const { client } = makeClient()
    const url = 'http://public.example.com:5555/'

    await expectCode(client.request({ url, headers: { 'X-A': 'a\r\nX-Injected: 1' } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X-A': 'a\nb' } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X-A': 'a\u0000b' } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X A': 'a' } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X-A\r\nX-B': 'a' } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X-A': 'a', 'x-a': 'b' } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X-A': 'é€'.repeat(10) } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: { 'X-A': 'a'.repeat(9000) } }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, headers: Object.fromEntries(Array.from({ length: 60 }, (_, index) => [`x-h${index}`, '1'])) }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, method: 'TRACE' }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, method: 'CONNECT' }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, method: 'GET', body: 'x' }), 'INVALID_REQUEST')
    await expectCode(client.request({ url, method: 'POST', body: Buffer.alloc(300 * 1024) }), 'INVALID_REQUEST')
    await expectCode(client.request({ url: 42 as unknown as string }), 'INVALID_REQUEST')
  })

  it('the connector sets no cookies of its own and does not persist Set-Cookie between requests', async () => {
    const fx = await startServer((req, res) => {
      res.writeHead(200, { 'set-cookie': 'sid=server-session' })
      res.end('ok')
    })
    const { client } = makeClient()

    await client.request({ url: `http://public.example.com:${fx.port}/` })
    await client.request({ url: `http://public.example.com:${fx.port}/` })

    assert.equal(fx.hits[1]?.headers.cookie, undefined)
  })
})

// ───────────── sanitização de erros ─────────────

describe('outbound HTTP: errors never leak secrets, addresses or ports', () => {
  it('20. no error in any failure mode contains credentials, tokens, resolved IPs, ports or the URL', async () => {
    const SECRET = 'SUPERSECRET-9f3a'
    const fx = await startServer((req, res, f) => {
      if (req.url?.startsWith('/redir-private')) redirectTo(res, 302, `http://10.77.88.99:${f.port}/?token=${SECRET}`)
      else if (req.url?.startsWith('/redir-name')) redirectTo(res, 302, `http://leaky.example.com:${f.port}/?token=${SECRET}`)
      else if (req.url?.startsWith('/big')) res.writeHead(200, { 'content-length': '99999999' }), res.write('x')
      else ok(res)
    })
    const closed = await startServer((req, res) => ok(res))
    const closedPort = closed.port

    await closed.close()

    const { client } = makeClient({ ...allLocal, 'leaky.example.com': ['10.77.88.99', '127.0.0.1'], 'dnserr.example.com': () => { throw new Error(`lookup failed for ${SECRET} 10.77.88.99`) } })
    const headers = { Authorization: `Bearer ${SECRET}`, Cookie: `sid=${SECRET}` }
    const base = `http://public.example.com:${fx.port}`
    const scenarios: Promise<unknown>[] = [
      client.request({ url: `http://user:${SECRET}@public.example.com:${fx.port}/?token=${SECRET}`, headers }),
      client.request({ url: `${base}/redir-private?token=${SECRET}`, headers }),
      client.request({ url: `${base}/redir-name?token=${SECRET}`, headers }),
      client.request({ url: `http://dnserr.example.com:${fx.port}/?token=${SECRET}`, headers }),
      client.request({ url: `http://public.example.com:${closedPort}/?token=${SECRET}`, headers }),
      client.request({ url: `${base}/big?token=${SECRET}`, headers }),
      client.request({ url: `http://127.0.0.1:${fx.port}/?token=${SECRET}`, headers }),
      client.request({ url: `${base}/?token=${SECRET}`, headers: { ...headers, Host: 'evil' } }),
      client.request({ url: `${base}/?token=${SECRET}`, headers, limits: { deadlineMs: -5 } }),
    ]
    const settled = await Promise.allSettled(scenarios)

    assert.ok(settled.every((result) => result.status === 'rejected'))

    for (const result of settled) {
      const error = (result as PromiseRejectedResult).reason as OutboundHttpError
      const text = [JSON.stringify(error), error.message, error.stack, String(error), JSON.stringify(Object.getOwnPropertyNames(error))].join('\n')

      assert.ok(error instanceof OutboundHttpError)
      assert.equal((error as { cause?: unknown }).cause, undefined)

      for (const leak of [SECRET, '10.77.88.99', '127.0.0.1', String(fx.port), String(closedPort), 'leaky', 'dnserr', 'public.example.com']) {
        assert.ok(!text.includes(leak), `${error.code} leaks "${leak}"`)
      }
    }
  })
})

// ───────────── garantias estruturais ─────────────

describe('outbound HTTP: structural guarantees (no production bypass)', () => {
  const srcDir = path.join(__dirname, '..', 'src')
  const sources = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? sources(path.join(dir, entry.name)) : entry.name.endsWith('.ts') ? [path.join(dir, entry.name)] : []))

  it('only the checker and the alert notifier call the connector, through the production instance; createOutboundHttp is never used by application code', () => {
    const callers = ['checker.ts', 'alertNotifier.ts']

    for (const file of sources(srcDir)) {
      if (file.endsWith(`${path.sep}outboundHttp.ts`)) continue

      const text = fs.readFileSync(file, 'utf8')

      assert.ok(!/createOutboundHttp|createCaresResolver/.test(text), `${file} builds its own connector`)

      // safeLog.ts importa apenas a CLASSE de erro (para descrevê-la sem vazar dados), nunca o cliente.
      if (/outboundHttp\.request|\boutboundHttp\b\s*[,}]/.test(text)) assert.ok(callers.some((name) => file.endsWith(`${path.sep}${name}`)), `${file} references the connector`)
    }
  })

  it('the connector module reads no environment variables, disables nothing in TLS and uses no Agent or proxy', () => {
    const text = fs.readFileSync(path.join(srcDir, 'security', 'outboundHttp.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

    assert.ok(!/process\.env/.test(text))
    assert.ok(!/rejectUnauthorized\s*:\s*false/.test(text))
    assert.ok(!/NODE_TLS_REJECT_UNAUTHORIZED/.test(text))
    assert.ok(!/new\s+(http|https)\.Agent|globalAgent|keepAlive\s*:\s*true/.test(text))
    assert.ok(!/axios|undici|proxy\s*:/i.test(text.replace(/proxy-|x-forwarded/gi, '')))
  })

  it('the production instance exposes only request(), with the strict policy (127.0.0.1 is refused even as a resolved name)', async () => {
    assert.deepEqual(Object.keys(outboundHttp), ['request'])
    assert.equal(validateResolvedAddresses(['127.0.0.1']).allowed, false)
  })

  it('the health checker no longer uses axios and calls the connector', () => {
    const checker = fs.readFileSync(path.join(srcDir, 'services', 'checker.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')

    assert.ok(!/axios/.test(checker))
    assert.ok(/outboundHttp\.request\(/.test(checker))
  })
})


// ───────────── SKY-01 (01C.10): headers do usuário nunca mudam de origem ─────────────

describe('outbound HTTP: redirect header policy (SKY-01)', () => {
  /** Valores sentinela FICTÍCIOS; nenhum credencial real. */
  const SENT: Record<string, string> = {
    authorization: 'Bearer SENTINEL-AUTH-ONE',
    cookie: 'sid=SENTINEL-COOKIE-TWO',
    'x-custom-secret': 'SENTINEL-CUSTOM-THREE',
    'x-customer-key': 'SENTINEL-KEY-FOUR',
    'x-hmac': 'SENTINEL-HMAC-FIVE',
    'x-trace-id': 'SENTINEL-TRACE-SIX',
    'x-tenant': 'SENTINEL-TENANT-SEVEN',
    accept: 'SENTINEL-ACCEPT-EIGHT',
    'user-agent': 'SENTINEL-UA-NINE',
  }
  /** O que o conector envia sozinho (sem nenhum valor do usuário). */
  const CONNECTOR_ONLY = ['accept', 'accept-encoding', 'connection', 'host', 'user-agent']
  const hasSentinel = (hit: Hit) => Object.values(hit.headers).some((value) => String(value).includes('SENTINEL'))
  const assertConnectorOnly = (hit: Hit | undefined, label: string) => {
    assert.ok(hit, `${label}: no request reached the destination`)
    assert.deepEqual(Object.keys(hit.headers).sort(), CONNECTOR_ONLY, `${label}: only connector headers`)
    assert.equal(hit.headers['user-agent'], 'Monitorae-HealthCheck/1.0', label)
    assert.equal(hit.headers.accept, '*/*', label)
    assert.equal(hasSentinel(hit), false, `${label}: no sentinel value anywhere`)
  }
  const assertAllKept = (hit: Hit | undefined, label: string) => {
    assert.ok(hit, label)

    for (const [name, value] of Object.entries(SENT)) assert.equal(hit.headers[name], value, `${label}: ${name}`)
  }
  const toOtherOrigin = async (kind: 'host' | 'port', headers: Record<string, string> = SENT) => {
    const target = await startServer((req, res) => ok(res, 'target'))
    const origin = await startServer((req, res) => redirectTo(res, 302, `http://${kind === 'host' ? 'other' : 'public'}.example.com:${target.port}/x`))
    const { client } = makeClient()

    await client.request({ url: `http://public.example.com:${origin.port}/start`, headers })

    return { target, origin }
  }

  it('1. Authorization does not cross origins', async () => {
    const { target, origin } = await toOtherOrigin('host', { authorization: SENT.authorization })

    assert.equal(origin.hits[0]?.headers.authorization, SENT.authorization, 'the first origin did receive it')
    assertConnectorOnly(target.hits[0], 'authorization')
  })

  it('2. Cookie does not cross origins', async () => {
    const { target } = await toOtherOrigin('host', { Cookie: SENT.cookie })

    assertConnectorOnly(target.hits[0], 'cookie')
  })

  it('3. a custom header carrying a secret does not cross origins', async () => {
    const { target } = await toOtherOrigin('host', { 'X-Custom-Secret': SENT['x-custom-secret'] })

    assertConnectorOnly(target.hits[0], 'custom secret')
  })

  it('4. headers with innocent-looking names that carry a secret do not cross origins (no name blacklist)', async () => {
    const { target } = await toOtherOrigin('host', { 'x-customer-key': SENT['x-customer-key'], 'x-hmac': SENT['x-hmac'], 'x-trace-id': SENT['x-trace-id'], 'x-tenant': SENT['x-tenant'], 'x-request-source': 'SENTINEL-ANY-TEN' })

    assertConnectorOnly(target.hits[0], 'harmless names')
  })

  it('4b. user-supplied Accept / User-Agent do not cross either: the connector sets its own constants', async () => {
    const { target, origin } = await toOtherOrigin('host', { accept: SENT.accept, 'user-agent': SENT['user-agent'] })

    assert.equal(origin.hits[0]?.headers.accept, SENT.accept)
    assertConnectorOnly(target.hits[0], 'accept/user-agent')
  })

  it('5. same-origin redirects keep every header, across several hops', async () => {
    const origin = await startServer((req, res) => {
      if (req.url === '/a') redirectTo(res, 302, '/b')
      else if (req.url === '/b') redirectTo(res, 307, `http://public.example.com:${origin.port}/c`)
      else ok(res)
    })
    const { client } = makeClient()

    await client.request({ url: `http://public.example.com:${origin.port}/a`, headers: SENT })
    assert.equal(origin.hits.length, 3)
    origin.hits.forEach((hit, index) => assertAllKept(hit, `same-origin hop ${index}`))
  })

  it('6. a port change is a different origin', async () => {
    const { target } = await toOtherOrigin('port')

    assertConnectorOnly(target.hits[0], 'port change')
  })

  it('7. a hostname change is a different origin (same port, same machine)', async () => {
    const origin = await startServer((req, res) => (req.url === '/start' ? redirectTo(res, 302, `http://other.example.com:${origin.port}/x`) : ok(res)))
    const { client } = makeClient()

    await client.request({ url: `http://public.example.com:${origin.port}/start`, headers: SENT })
    assertAllKept(origin.hits[0], 'first hop')
    assert.equal(origin.hits[1]?.headers.host, `other.example.com:${origin.port}`)
    assertConnectorOnly(origin.hits[1], 'hostname change')
  })

  it('8. a protocol change is a different origin (HTTP → HTTPS), and the origin comparison counts protocol, hostname and port', { skip: tlsSkip }, async () => {
    const secure = await startServer((req, res) => ok(res, 'secure'), { key: goodCert?.key, cert: goodCert?.cert })
    const plain = await startServer((req, res) => redirectTo(res, 301, `https://public.example.com:${secure.port}/up`))
    const { client } = makeClient(allLocal, { tls: { ca: goodCert?.cert } })

    await client.request({ url: `http://public.example.com:${plain.port}/`, headers: SENT })
    assertConnectorOnly(secure.hits[0], 'http → https')

    const parse = (url: string) => {
      const destination = validateDestinationUrl(url)

      assert.ok(destination.allowed, url)

      return destination
    }

    assert.equal(isSameOrigin(parse('http://a.example.com:8080/x'), parse('http://a.example.com:8080/y?q=1')), true)
    assert.equal(isSameOrigin(parse('http://a.example.com:8080/'), parse('https://a.example.com:8080/')), false, 'protocol alone')
    assert.equal(isSameOrigin(parse('http://a.example.com:8080/'), parse('http://b.example.com:8080/')), false, 'hostname alone')
    assert.equal(isSameOrigin(parse('http://a.example.com:8080/'), parse('http://a.example.com:8081/')), false, 'port alone')
    assert.equal(isSameOrigin(parse('http://a.example.com/'), parse('http://a.example.com:80/')), true, 'implicit default port')
    assert.equal(isSameOrigin(parse('https://a.example.com/'), parse('https://A.Example.com:443/')), true, 'implicit default port, case-insensitive host')
  })

  it('9. a chain of redirects: same-origin hops keep headers until the first origin change; afterwards none, even on later same-origin hops', async () => {
    const target = await startServer((req, res) => (req.url === '/c' ? redirectTo(res, 307, '/d') : ok(res)))
    const origin = await startServer((req, res) => {
      if (req.url === '/a') redirectTo(res, 302, '/b')
      else redirectTo(res, 302, `http://other.example.com:${target.port}/c`)
    })
    const { client } = makeClient()
    const response = await client.request({ url: `http://public.example.com:${origin.port}/a`, headers: SENT })

    assert.equal(response.redirects, 3)
    origin.hits.forEach((hit, index) => assertAllKept(hit, `origin hop ${index}`))
    assert.equal(target.hits.length, 2)
    target.hits.forEach((hit, index) => assertConnectorOnly(hit, `target hop ${index}`))
  })

  it('10. returning to the initial origin does not restore the removed headers', async () => {
    const origin = await startServer((req, res) => (req.url === '/start' ? redirectTo(res, 302, `http://other.example.com:${target.port}/x`) : ok(res, 'back')))
    const target = await startServer((req, res) => redirectTo(res, 302, `http://public.example.com:${origin.port}/final`))
    const { client } = makeClient()
    const response = await client.request({ url: `http://public.example.com:${origin.port}/start`, headers: SENT })

    assert.equal(response.body.toString(), 'back')
    assertAllKept(origin.hits[0], 'first visit')
    assertConnectorOnly(target.hits[0], 'other origin')
    assertConnectorOnly(origin.hits[1], 'back on the initial origin')
  })

  it('11. a redirect to a private destination is refused at every kind of target, sends nothing there and leaks nothing in the error', async () => {
    const internal = await startServer((req, res) => ok(res, 'internal'))
    const targets = [`http://127.0.0.1:${internal.port}/`, 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', `http://private.example.com:${internal.port}/`, 'http://localhost/']

    for (const location of targets) {
      const origin = await startServer((req, res) => redirectTo(res, 302, location))
      const { client } = makeClient({ ...allLocal, 'private.example.com': ['10.0.0.5'] })
      const error = await rejection(client.request({ url: `http://public.example.com:${origin.port}/`, headers: SENT }))

      assert.ok(['REDIRECT_BLOCKED', 'DESTINATION_BLOCKED', 'DNS_BLOCKED'].includes(error.code), `${location}: ${error.code}`)

      const everything = [String(error), error.message, error.stack ?? '', JSON.stringify(error)].join('\n')

      assert.equal(everything.includes('SENTINEL'), false, location)
    }

    assert.equal(internal.hits.length, 0, 'nothing was ever sent to the private destination')
  })

  it('12. method and body rules are unchanged: 307 keeps method+body+headers on the same origin, is blocked across origins, and 301/302/303 become body-less GETs', async () => {
    const other = await startServer((req, res) => ok(res))
    const fx = await startServer((req, res) => {
      const url = req.url ?? ''

      if (url === '/307') redirectTo(res, 307, '/final')
      else if (url === '/307/x') redirectTo(res, 307, `http://other.example.com:${other.port}/final`)
      else if (url === '/302/x') redirectTo(res, 302, `http://other.example.com:${other.port}/final`)
      else if (url === '/303') redirectTo(res, 303, '/final')
      else ok(res)
    })
    const { client } = makeClient()
    const base = `http://public.example.com:${fx.port}`
    const headers = { ...SENT, 'content-type': 'application/json' }
    const post = (suffix: string) => client.request({ url: `${base}${suffix}`, method: 'POST', body: '{"k":1}', headers })

    await post('/307')
    assert.deepEqual([fx.hits[1]?.method, fx.hits[1]?.body, fx.hits[1]?.headers['content-type'], fx.hits[1]?.headers['x-hmac']], ['POST', '{"k":1}', 'application/json', SENT['x-hmac']])

    await expectCode(post('/307/x'), 'REDIRECT_BODY_BLOCKED')
    assert.equal(other.hits.length, 0, 'body and headers never reached the other origin')

    fx.hits.length = 0
    await post('/303')
    assert.deepEqual([fx.hits[1]?.method, fx.hits[1]?.body], ['GET', ''])
    assert.equal(fx.hits[1]?.headers['x-hmac'], SENT['x-hmac'], '303 on the same origin keeps the headers')

    await post('/302/x')
    assert.equal(other.hits[0]?.method, 'GET')
    assert.equal(other.hits[0]?.body, '')
    assertConnectorOnly(other.hits[0], 'POST → GET across origins: no Content-Type, no Content-Length, nothing from the user')
  })

  it('13. no secret reaches logs or errors: connector errors and the full health-check flow (console output captured)', async () => {
    const internal = await startServer((req, res) => ok(res, 'internal'))
    const origin = await startServer((req, res) => redirectTo(res, 302, `http://127.0.0.1:${internal.port}/`))
    const { client } = makeClient()
    const writes: string[] = []
    // Só os métodos de `console`: o executor de testes usa process.stdout/stderr para reportar eventos ao processo pai,
    // então trocar `write` perderia resultados de outros testes (e poderia esconder uma falha).
    const capture = (...args: unknown[]) => {
      writes.push(args.map(String).join(' '))
    }

    mock.method(outboundHttp, 'request', client.request)

    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, method, capture)

    try {
      const url = `http://public.example.com:${origin.port}/start`
      const result = await runHealthCheck({ url, method: 'GET', headers: SENT, expectedStatus: [200], timeout: 5000 } as never)
      const error = await rejection(client.request({ url, headers: SENT }))

      writes.push(JSON.stringify(result), String(error), error.message, JSON.stringify(error))
    } finally {
      mock.restoreAll()
    }

    assert.equal(writes.join('\n').includes('SENTINEL'), false)
    assert.equal(internal.hits.length, 0)
  })
})
