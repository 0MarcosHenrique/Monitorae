/**
 * Apoio dos testes do checker (01C.3): servidores HTTP locais descartáveis + um cliente `OutboundHttp` de TESTE
 * (resolvedor falso, política de endereços que aceita só 127.0.0.1 e, opcionalmente, um dialer que "leva" um IP
 * público simulado até o servidor local). Isso é injeção de dependências do conector; a instância de produção
 * (`outboundHttp`) não tem nada disso. Os testes instalam o cliente com `mock.method(outboundHttp, 'request', ...)`.
 */
import http from 'node:http'
import net from 'node:net'
import { BLOCKED_PORTS, validateResolvedAddresses } from '../../src/security/destinationPolicy'
import { createOutboundHttp, type OutboundHttp, type OutboundHttpDeps } from '../../src/security/outboundHttp'

export type Hit = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }
export type Fixture = { port: number; hits: Hit[]; connections: number; closedSockets: number; close: () => Promise<void> }
export type FixtureHandler = (req: http.IncomingMessage, res: http.ServerResponse, fixture: Fixture, body: string) => void

export const startFixture = async (handler: FixtureHandler): Promise<Fixture> => {
  const sockets = new Set<net.Socket>()
  const fixture = { hits: [], connections: 0, closedSockets: 0 } as unknown as Fixture
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []

    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')

      fixture.hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body })
      handler(req, res, fixture, body)
    })
  })

  server.on('connection', (socket) => {
    fixture.connections += 1
    sockets.add(socket)
    socket.on('error', () => undefined)
    socket.on('close', () => {
      fixture.closedSockets += 1
      sockets.delete(socket)
    })
  })

  for (let attempt = 0; attempt < 20; attempt += 1) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

    const port = (server.address() as net.AddressInfo).port

    if (port >= 1024 && !BLOCKED_PORTS.has(port)) {
      fixture.port = port
      break
    }

    await new Promise((resolve) => server.close(resolve))
  }

  fixture.close = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy()
      server.close(() => resolve())
    })

  return fixture
}

export const waitUntil = async (condition: () => boolean, timeoutMs = 3000) => {
  const started = Date.now()

  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitUntil timed out')

    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export type DnsMap = Record<string, string[] | ((call: number) => string[])>

/** Política DOS TESTES: aceita só 127.0.0.1; qualquer outro endereço passa pela política pública real. */
export const testAddressPolicy: OutboundHttpDeps['addressPolicy'] = (addresses) =>
  addresses.length > 0 && addresses.every((address) => address === '127.0.0.1')
    ? { allowed: true, addresses: [...addresses] }
    : validateResolvedAddresses(addresses)

/**
 * Dialer de teste: conecta SEMPRE ao servidor local da porta pedida, mas o socket reporta o endereço aprovado como
 * `remoteAddress`, simulando "um IP público que é o nosso servidor". Só vale para endereços públicos que passaram
 * pela política real; o conector continua verificando `remoteAddress` contra o aprovado.
 */
export const loopbackDialer: NonNullable<OutboundHttpDeps['dialer']> = (address, port, { signal }) =>
  new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    const abort = () => socket.destroy()

    signal.addEventListener('abort', abort, { once: true })
    socket.once('error', reject)
    socket.once('connect', () => {
      signal.removeEventListener('abort', abort)
      Object.defineProperty(socket, 'remoteAddress', { get: () => address })
      resolve(socket)
    })
  })

export const makeTestOutbound = (map: DnsMap, extra: Partial<OutboundHttpDeps> = {}): { client: OutboundHttp; resolved: string[] } => {
  const resolved: string[] = []
  const client = createOutboundHttp({
    resolver: async (hostname) => {
      resolved.push(hostname)

      const entry = map[hostname]

      if (entry === undefined) throw new Error(`ENOTFOUND ${hostname}`)

      return typeof entry === 'function' ? entry(resolved.filter((name) => name === hostname).length) : entry
    },
    addressPolicy: testAddressPolicy,
    ...extra,
  })

  return { client, resolved }
}
