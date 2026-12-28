/**
 * ARC-07 (01C.12B-3): o prazo da entrega SMTP DESTRÓI a conexão (o retorno da Promise não basta). Servidor SMTP FALSO e local
 * que bloqueia, cai antes/depois do DATA ou responde depois do prazo. O prazo é reduzido só neste arquivo (LIMITS é restaurado).
 * O resultado continua UNKNOWN quando o corpo pode ter chegado: cancelar localmente não desfaz uma mensagem já recebida.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, afterEach, before, describe, it } from 'node:test'
import { LIMITS } from '../src/security/limits'
import { attemptDelivery } from '../src/services/alertNotifier'

type Behaviour = { silentAfterEhlo?: boolean; dropBeforeData?: boolean; dropAfterBody?: boolean; delayFinalMs?: number }
type Fake = { port: number; open: () => number; bodies: number; closedAtMs: number[]; repliedAtMs: number[]; close: () => void }

const fakeSmtp = (behaviour: Behaviour): Promise<Fake> =>
  new Promise((resolve) => {
    const sockets = new Set<net.Socket>()
    const fake = { bodies: 0, closedAtMs: [] as number[], repliedAtMs: [] as number[] }
    const server = net.createServer((socket) => {
      sockets.add(socket)
      let buffer = ''
      let data = false

      socket.on('error', () => undefined)
      socket.on('close', () => {
        sockets.delete(socket)
        fake.closedAtMs.push(Date.now())
      })
      socket.write('220 fake ESMTP\r\n')
      socket.on('data', (chunk) => {
        buffer += chunk.toString('latin1')

        for (;;) {
          if (data) {
            const end = buffer.indexOf('\r\n.\r\n')

            if (end < 0) return
            fake.bodies += 1
            buffer = buffer.slice(end + 5)
            data = false
            if (behaviour.dropAfterBody) return void socket.destroy()
            setTimeout(() => {
              if (!socket.destroyed) {
                fake.repliedAtMs.push(Date.now())
                socket.write('250 queued\r\n')
              }
            }, behaviour.delayFinalMs ?? 0)
            continue
          }

          const eol = buffer.indexOf('\r\n')

          if (eol < 0) return

          const line = buffer.slice(0, eol)

          buffer = buffer.slice(eol + 2)
          if (/^EHLO/i.test(line)) behaviour.silentAfterEhlo ? undefined : socket.write('250-fake\r\n250 AUTH PLAIN\r\n')
          else if (/^AUTH/i.test(line)) socket.write('235 ok\r\n')
          else if (/^MAIL/i.test(line)) behaviour.dropBeforeData ? socket.destroy() : socket.write('250 ok\r\n')
          else if (/^RCPT/i.test(line)) socket.write('250 ok\r\n')
          else if (/^DATA/i.test(line)) {
            socket.write('354 go\r\n')
            data = true
          } else socket.write('221 bye\r\n')
        }
      })
    })

    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: (server.address() as net.AddressInfo).port,
        open: () => sockets.size,
        get bodies() { return fake.bodies },
        closedAtMs: fake.closedAtMs,
        repliedAtMs: fake.repliedAtMs,
        close: () => { for (const s of sockets) s.destroy(); server.close() },
      }),
    )
  })

const limits = LIMITS as unknown as Record<string, number>
const original = { deadline: LIMITS.smtpDeliveryDeadlineMs }
const saved = { ...process.env }
let fakes: Fake[] = []
const originalError = console.error

before(() => {
  console.error = () => undefined
})
after(() => {
  console.error = originalError
})
afterEach(() => {
  limits.smtpDeliveryDeadlineMs = original.deadline
  process.env = { ...saved }
  for (const f of fakes) f.close()
  fakes = []
})

const start = async (behaviour: Behaviour, deadlineMs = 600) => {
  const fake = await fakeSmtp(behaviour)

  fakes.push(fake)
  limits.smtpDeliveryDeadlineMs = deadlineMs
  Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(fake.port), SMTP_USER: 'u', SMTP_PASS: 'FAKE-PASS', ALERT_EMAIL_FROM: 'a@monitor.example.test', ALERT_EMAIL_TO: 'to@example.test' })

  return fake
}
const waitFor = async (check: () => boolean, ms = 2_000) => {
  const until = Date.now() + ms

  while (!check() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20))
}

describe('01C.12B-3 ARC-07: SMTP deadline really tears the connection down', () => {
  it('a server that accepts the connection and then blocks: UNKNOWN at the deadline and the socket is closed promptly (not at the 8 s socket timeout)', async () => {
    const fake = await start({ silentAfterEhlo: true })
    const startedAt = Date.now()
    const outcome = await attemptDelivery('EMAIL', 'm')

    assert.deepEqual(outcome, { kind: 'UNKNOWN', code: 'EMAIL_DEADLINE' })
    await waitFor(() => fake.closedAtMs.length === 1, 1_500)
    assert.equal(fake.closedAtMs.length, 1, 'the client connection stayed open after the deadline')
    assert.ok(fake.closedAtMs[0] - startedAt < 600 + 1_500, `closed ${fake.closedAtMs[0] - startedAt}ms after start (socket timeout is ${LIMITS.smtpSocketTimeoutMs}ms)`)
  })

  it('a server that replies AFTER the deadline: UNKNOWN, the body did reach the server, and the client had already closed (no silent late acceptance)', async () => {
    const fake = await start({ delayFinalMs: 2_000 })
    const outcome = await attemptDelivery('EMAIL', 'm')

    assert.deepEqual(outcome, { kind: 'UNKNOWN', code: 'EMAIL_DEADLINE' })
    assert.equal(fake.bodies, 1, 'the provider received the body: cancelling locally does not undo it')
    await waitFor(() => fake.closedAtMs.length === 1, 1_000)
    assert.equal(fake.closedAtMs.length, 1)
    // a resposta tardia do servidor encontrou o socket já destruído
    await new Promise((resolve) => setTimeout(resolve, 2_200))
    assert.deepEqual(fake.repliedAtMs, [], 'the server could still reply to a client that should be gone')
  })

  it('dropped before DATA is TRANSIENT (nothing delivered); dropped after the body is UNKNOWN', async () => {
    await start({ dropBeforeData: true }, 5_000)
    assert.equal((await attemptDelivery('EMAIL', 'm')).kind, 'TRANSIENT')
    fakes.pop()?.close()
    await start({ dropAfterBody: true }, 5_000)
    assert.equal((await attemptDelivery('EMAIL', 'm')).kind, 'UNKNOWN')
  })

  it('abandoned operations do not accumulate connections or timers', async () => {
    const fake = await start({ silentAfterEhlo: true }, 250)
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
    const baseline = timers()

    for (let i = 0; i < 12; i++) assert.equal((await attemptDelivery('EMAIL', 'm')).kind, 'UNKNOWN')

    await waitFor(() => fake.open() === 0, 2_000)
    assert.equal(fake.open(), 0, 'connections were left open')
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.ok(timers() <= baseline + 2, `timers grew from ${baseline} to ${timers()}`)
  })

  it('an AbortSignal (shutdown) also destroys the connection', async () => {
    const fake = await start({ silentAfterEhlo: true }, 10_000)
    const controller = new AbortController()
    const pending = attemptDelivery('EMAIL', 'm', { signal: controller.signal })

    await waitFor(() => fake.open() === 1, 1_500)
    controller.abort()
    assert.equal((await pending).kind, 'UNKNOWN')
    await waitFor(() => fake.open() === 0, 1_000)
    assert.equal(fake.open(), 0)
  })
})
