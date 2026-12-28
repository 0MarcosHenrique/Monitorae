/**
 * 01C.3 — DNS de produção (c-ares) contra um servidor DNS UDP falso local e leitura de corpo com truncamento.
 * REAL: resolvedor c-ares (`dns.Resolver`), pacotes UDP, sockets, cancelamento. SIMULADO: o servidor DNS (responde o
 * que o teste mandar) e a política "só 127.0.0.1" nos testes que conectam ao servidor local.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import { after, describe, it } from 'node:test'
import zlib from 'node:zlib'
import { createCaresResolver, createOutboundHttp, OutboundHttpError, type OutboundErrorCode } from '../src/security/outboundHttp'
import { loopbackDialer, startFixture, testAddressPolicy, waitUntil, type Fixture } from './helpers/publicDestinations'

type Zone = Record<string, { a?: string[]; aaaa?: string[]; nxdomain?: boolean; servfail?: ('a' | 'aaaa')[] }>

const sockets: dgram.Socket[] = []
const fixtures: Fixture[] = []

const ipv6Bytes = (address: string): Buffer => {
  const [head, tail = ''] = address.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right].map((group) => parseInt(group, 16))
  const buffer = Buffer.alloc(16)

  groups.forEach((group, index) => buffer.writeUInt16BE(group, index * 2))

  return buffer
}

/** Servidor DNS mínimo (A/AAAA/NXDOMAIN/NODATA). `silent` ignora as consultas (resolvedor lento). */
const startDns = async (zone: Zone, options: { silent?: boolean } = {}) => {
  const socket = dgram.createSocket('udp4')
  const queries: string[] = []

  socket.on('message', (message, remote) => {
    const labels: string[] = []
    let offset = 12

    while (message[offset] !== 0) {
      labels.push(message.subarray(offset + 1, offset + 1 + message[offset]!).toString())
      offset += message[offset]! + 1
    }

    const name = labels.join('.')
    const type = message.readUInt16BE(offset + 1)
    const question = message.subarray(12, offset + 5)

    queries.push(`${name}/${type}`)

    if (options.silent) return

    const entry = zone[name]
    const records = type === 1 ? (entry?.a ?? []).map((ip) => Buffer.from(ip.split('.').map(Number))) : type === 28 ? (entry?.aaaa ?? []).map(ipv6Bytes) : []
    const header = Buffer.alloc(12)

    header.writeUInt16BE(message.readUInt16BE(0), 0)
    const failing = entry?.servfail?.includes(type === 1 ? 'a' : 'aaaa')

    header.writeUInt16BE(0x8180 | (failing ? 2 : entry && !entry.nxdomain ? 0 : 3), 2)
    header.writeUInt16BE(1, 4)
    header.writeUInt16BE(records.length, 6)

    const answers = records.map((rdata) => {
      const record = Buffer.alloc(12)

      record.writeUInt16BE(0xc00c, 0)
      record.writeUInt16BE(type, 2)
      record.writeUInt16BE(1, 4)
      record.writeUInt32BE(60, 6)
      record.writeUInt16BE(rdata.length, 10)

      return Buffer.concat([record, rdata])
    })

    socket.send(Buffer.concat([header, question, ...answers]), remote.port, remote.address)
  })
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve))
  sockets.push(socket)

  return { server: `127.0.0.1:${socket.address().port}`, queries }
}

const serve = async (handler: Parameters<typeof startFixture>[0]) => {
  const fixture = await startFixture(handler)

  fixtures.push(fixture)

  return fixture
}

const codeOf = async (promise: Promise<unknown>): Promise<OutboundErrorCode> => {
  try {
    await promise
  } catch (error) {
    assert.ok(error instanceof OutboundHttpError)

    return error.code
  }

  throw new Error('expected rejection')
}

after(async () => {
  for (const socket of sockets) socket.close()
  await Promise.all(fixtures.map((fixture) => fixture.close()))
})

describe('production DNS resolver (c-ares) against a fake DNS server', () => {
  it('resolves A and AAAA, and connects to the resolved address end to end (Host keeps the name)', async () => {
    const dnsServer = await startDns({ 'public.example.com': { a: ['127.0.0.1'] } })
    const fx = await serve((req, res) => (res.writeHead(200), res.end('via-dns')))
    const resolver = createCaresResolver({ servers: [dnsServer.server], timeoutMs: 500, tries: 1 })

    assert.deepEqual(await resolver('public.example.com', new AbortController().signal), ['127.0.0.1'])

    const client = createOutboundHttp({ resolver, addressPolicy: testAddressPolicy })
    const response = await client.request({ url: `http://public.example.com:${fx.port}/` })

    assert.equal(response.body.toString(), 'via-dns')
    assert.equal(fx.hits[0]?.headers.host, `public.example.com:${fx.port}`)
    assert.ok(dnsServer.queries.some((query) => query.endsWith('/1')) && dnsServer.queries.some((query) => query.endsWith('/28')))

    const dual = await startDns({ 'dual.example.com': { a: ['93.184.216.34'], aaaa: ['2606:2800:220:1:248:1893:25c8:1946'] } })

    assert.deepEqual(await createCaresResolver({ servers: [dual.server], timeoutMs: 500, tries: 1 })('dual.example.com', new AbortController().signal), ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'])
  })

  it('NXDOMAIN / no records → DNS_FAILED; private, metadata, loopback, ULA and mixed answers → DNS_BLOCKED with no connection', async () => {
    const dnsServer = await startDns({
      'gone.example.com': { nxdomain: true },
      'private.example.com': { a: ['10.0.0.5'] },
      'meta.example.com': { a: ['169.254.169.254'] },
      'mixed.example.com': { a: ['127.0.0.1', '10.0.0.5'] },
      'mixed6.example.com': { a: ['127.0.0.1'], aaaa: ['fd00::1'] },
      'ula.example.com': { aaaa: ['fd00::1'] },
      'cgnat.example.com': { a: ['100.100.100.200'] },
    })
    const fx = await serve((req, res) => res.end('x'))
    const client = createOutboundHttp({ resolver: createCaresResolver({ servers: [dnsServer.server], timeoutMs: 500, tries: 1 }), addressPolicy: testAddressPolicy })

    assert.equal(await codeOf(client.request({ url: `http://gone.example.com:${fx.port}/` })), 'DNS_FAILED')
    assert.equal(await codeOf(client.request({ url: `http://unknown.example.com:${fx.port}/` })), 'DNS_FAILED')

    for (const host of ['private', 'meta', 'mixed', 'mixed6', 'ula', 'cgnat']) {
      assert.equal(await codeOf(client.request({ url: `http://${host}.example.com:${fx.port}/` })), 'DNS_BLOCKED', host)
    }

    assert.equal(fx.connections, 0)
  })

  it('14. partially failed answers are inconclusive and fail closed: A ok + AAAA SERVFAIL, and the reverse; NODATA for one family is fine', async () => {
    const dnsServer = await startDns({
      'v6broken.example.com': { a: ['127.0.0.1'], servfail: ['aaaa'] },
      'v4broken.example.com': { aaaa: ['2606:4700:4700::1111'], servfail: ['a'] },
      'v4only.example.com': { a: ['127.0.0.1'] },
    })
    const fx = await serve((req, res) => (res.writeHead(200), res.end('ok')))
    const client = createOutboundHttp({ resolver: createCaresResolver({ servers: [dnsServer.server], timeoutMs: 500, tries: 1 }), addressPolicy: testAddressPolicy })

    assert.equal(await codeOf(client.request({ url: `http://v6broken.example.com:${fx.port}/` })), 'DNS_FAILED')
    assert.equal(await codeOf(client.request({ url: `http://v4broken.example.com:${fx.port}/` })), 'DNS_FAILED')
    assert.equal((await client.request({ url: `http://v4only.example.com:${fx.port}/` })).status, 200)
    assert.equal(fx.hits.length, 1)
  })

  it('a silent DNS server is cut by the total deadline and cancels the pending queries', async () => {
    const silent = await startDns({}, { silent: true })
    const client = createOutboundHttp({ resolver: createCaresResolver({ servers: [silent.server], timeoutMs: 5000, tries: 3 }), addressPolicy: testAddressPolicy })
    const started = Date.now()

    assert.equal(await codeOf(client.request({ url: 'http://public.example.com:5555/', limits: { deadlineMs: 250 } })), 'TIMEOUT')
    assert.ok(Date.now() - started < 1500)
    assert.ok(silent.queries.length >= 1)
  })

  it('slow DNS does not starve the libuv thread pool: crypto work keeps flowing while many lookups hang', async () => {
    const silent = await startDns({}, { silent: true })
    const client = createOutboundHttp({ resolver: createCaresResolver({ servers: [silent.server], timeoutMs: 5000, tries: 3 }), addressPolicy: testAddressPolicy })
    const hanging = Array.from({ length: 16 }, (_, index) => codeOf(client.request({ url: `http://host${index}.example.com:5555/`, limits: { deadlineMs: 1200 } })))

    await new Promise((resolve) => setTimeout(resolve, 100))

    const started = Date.now()

    for (let round = 0; round < 6; round += 1) {
      await new Promise<void>((resolve, reject) => crypto.pbkdf2('password', 'salt', 20_000, 32, 'sha256', (error) => (error ? reject(error) : resolve())))
    }

    assert.ok(Date.now() - started < 700, `thread pool was busy: ${Date.now() - started}ms`)
    assert.deepEqual(new Set(await Promise.all(hanging)), new Set(['TIMEOUT']))
  })
})

describe('connector: every HTTP method is subject to the same protections', () => {
  const client = createOutboundHttp({
    resolver: async (hostname) => (hostname === 'mixed.example.com' ? ['127.0.0.1', '10.0.0.5'] : hostname === 'public.example.com' ? ['127.0.0.1'] : ['10.0.0.5']),
    addressPolicy: testAddressPolicy,
  })

  it('POST/PUT/PATCH/DELETE/GET/HEAD/OPTIONS to blocked literals, private names and mixed DNS are refused before connecting', async () => {
    const fx = await serve((req, res) => res.end('x'))

    for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? '{"a":1}' : undefined

      assert.equal(await codeOf(client.request({ url: `http://127.0.0.1:${fx.port}/`, method, body })), 'DESTINATION_BLOCKED', method)
      assert.equal(await codeOf(client.request({ url: `http://[::1]:${fx.port}/`, method, body })), 'DESTINATION_BLOCKED', method)
      assert.equal(await codeOf(client.request({ url: `http://private.example.com:${fx.port}/`, method, body })), 'DNS_BLOCKED', method)
      assert.equal(await codeOf(client.request({ url: `http://mixed.example.com:${fx.port}/`, method, body })), 'DNS_BLOCKED', method)
    }

    assert.equal(fx.connections, 0)
  })

  it('redirects with 301/302/303/307/308 to blocked targets are refused for every method, and the body is never sent on', async () => {
    const internal = await serve((req, res) => res.end('x'))
    const origin = await serve((req, res) => {
      res.writeHead(Number((req.url ?? '').slice(1, 4)), { location: `http://127.0.0.1:${internal.port}/` })
      res.end()
    })

    for (const status of [301, 302, 303, 307, 308]) {
      for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        const body = method === 'GET' ? undefined : 'secret-body'
        const code = await codeOf(client.request({ url: `http://public.example.com:${origin.port}/${status}`, method, body }))

        assert.equal(code, 'REDIRECT_BLOCKED', `${status} ${method}`)
      }
    }

    assert.equal(internal.connections, 0)
  })
})

describe('connector: truncating mode (used by the health checker)', () => {
  const client = createOutboundHttp({ resolver: async () => ['127.0.0.1'], addressPolicy: testAddressPolicy, dialer: loopbackDialer })

  it('wire limit: keeps the first bytes, flags truncated, closes the connection; error mode still refuses', async () => {
    const fx = await serve((req, res) => {
      res.writeHead(200, { 'content-length': String(50 * 1024 * 1024) })

      const timer = setInterval(() => res.write(Buffer.alloc(65536, 66)), 1)

      res.on('close', () => clearInterval(timer))
    })
    const response = await client.request({ url: `http://public.example.com:${fx.port}/`, limits: { maxResponseBytes: 10_000 }, onBodyLimit: 'truncate' })

    assert.deepEqual([response.status, response.truncated, response.body.length, response.bytesOnWire], [200, true, 10_000, 10_000])
    await waitUntil(() => fx.closedSockets >= 1)
    assert.equal(await codeOf(client.request({ url: `http://public.example.com:${fx.port}/`, limits: { maxResponseBytes: 10_000 } })), 'RESPONSE_TOO_LARGE')
  })

  it('decoded limit: a gzip bomb yields a truncated prefix quickly; a truncated gzip prefix on the wire does not throw', async () => {
    const bomb = zlib.gzipSync(Buffer.alloc(128 * 1024 * 1024, 67))
    const noisy = zlib.gzipSync(crypto.randomBytes(200_000))
    const fx = await serve((req, res) => (res.writeHead(200, { 'content-encoding': 'gzip' }), res.end(req.url === '/bomb' ? bomb : noisy)))
    const started = Date.now()
    const decodedCut = await client.request({ url: `http://public.example.com:${fx.port}/bomb`, limits: { maxDecodedBytes: 4096 }, onBodyLimit: 'truncate' })

    assert.deepEqual([decodedCut.truncated, decodedCut.body.length, decodedCut.body[0]], [true, 4096, 67])
    assert.ok(Date.now() - started < 3000)

    const wireCut = await client.request({ url: `http://public.example.com:${fx.port}/noisy`, limits: { maxResponseBytes: 5000 }, onBodyLimit: 'truncate' })

    assert.equal(wireCut.truncated, true)
    assert.equal(await codeOf(client.request({ url: `http://public.example.com:${fx.port}/bomb`, limits: { maxDecodedBytes: 4096 } })), 'DECODED_TOO_LARGE')
  })

  it('a body within the limits is not flagged, and a corrupt gzip is still an error in truncating mode', async () => {
    const fx = await serve((req, res) => (req.url === '/bad' ? (res.writeHead(200, { 'content-encoding': 'gzip' }), res.end('not gzip')) : (res.writeHead(200), res.end('small'))))

    assert.equal((await client.request({ url: `http://public.example.com:${fx.port}/`, onBodyLimit: 'truncate' })).truncated, false)
    assert.equal(await codeOf(client.request({ url: `http://public.example.com:${fx.port}/bad`, onBodyLimit: 'truncate' })), 'DECOMPRESSION_FAILED')
  })
})
