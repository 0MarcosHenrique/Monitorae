/**
 * Entrega de e-mail com prazos (01C.6, achado C). Servidor SMTP FALSO e local (aceita a conexão e não responde, ou
 * cumprimenta e silencia); nenhum e-mail real é enviado. Mede quanto tempo a entrega prende quem a chamou (no worker,
 * é o slot de execução) e confere que a conexão é encerrada e que o log não revela host, usuário nem senha.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, afterEach, before, describe, it } from 'node:test'
import { LIMITS } from '../src/security/limits'
import { deliverAlert, EmailDeliveryTimeoutError, withDeadline } from '../src/services/alertNotifier'

type Fake = { port: number; sockets: net.Socket[]; closedAt: number[]; close: () => void }

const fakeSmtp = (greeting: boolean): Promise<Fake> =>
  new Promise((resolve) => {
    const sockets: net.Socket[] = []
    const closedAt: number[] = []
    const server = net.createServer((socket) => {
      sockets.push(socket)
      socket.resume() // sem ler, o servidor falso nunca perceberia o FIN do cliente
      socket.on('error', () => undefined)
      socket.on('close', () => closedAt.push(Date.now()))
      if (greeting) socket.write('220 fake.invalid ESMTP\r\n')
    })

    server.listen(0, '127.0.0.1', () => resolve({ port: (server.address() as net.AddressInfo).port, sockets, closedAt, close: () => { for (const s of sockets) s.destroy(); server.close() } }))
  })

const SECRET_PASS = 'FAKE-SMTP-PASSWORD-123'
const saved = { ...process.env }
const output: string[] = []
const originalWrite = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) }
let fakes: Fake[] = []

before(() => {
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => (output.push(String(chunk)), (originalWrite.out as (...a: unknown[]) => boolean)(chunk, ...rest))) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => (output.push(String(chunk)), (originalWrite.err as (...a: unknown[]) => boolean)(chunk, ...rest))) as typeof process.stderr.write
})
after(() => {
  process.stdout.write = originalWrite.out as typeof process.stdout.write
  process.stderr.write = originalWrite.err as typeof process.stderr.write
})
afterEach(() => {
  for (const fake of fakes) fake.close()
  fakes = []
  process.env = { ...saved }
})

const configure = (port: number) => {
  Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_USER: 'smtp-user-xyz', SMTP_PASS: SECRET_PASS, ALERT_EMAIL_FROM: 'from@example.test', ALERT_EMAIL_TO: 'to@example.test' })
}

describe('SMTP delivery is bounded', () => {
  it('9: server that accepts the connection but never greets: gives up at the greeting timeout and closes the socket', async () => {
    const fake = await fakeSmtp(false)

    fakes.push(fake)
    configure(fake.port)

    const started = Date.now()
    const sent = await deliverAlert('EMAIL', 'test message')
    const elapsed = Date.now() - started

    assert.equal(sent, false)
    assert.ok(elapsed >= LIMITS.smtpGreetingTimeoutMs - 500 && elapsed < LIMITS.smtpGreetingTimeoutMs + 3000, `took ${elapsed}ms`)
    await new Promise((resolve) => setTimeout(resolve, 500))
    assert.equal(fake.closedAt.length, 1, 'the client did not close its connection')
  })

  it('10: server that greets and then goes silent: gives up at the socket timeout (well before the 10 min default)', async () => {
    const fake = await fakeSmtp(true)

    fakes.push(fake)
    configure(fake.port)

    const started = Date.now()
    const sent = await deliverAlert('EMAIL', 'test message')
    const elapsed = Date.now() - started

    assert.equal(sent, false)
    assert.ok(elapsed < LIMITS.smtpDeliveryDeadlineMs + 1000, `took ${elapsed}ms`)
    assert.ok(elapsed < LIMITS.smtpSocketTimeoutMs + 4000, `took ${elapsed}ms`)

    for (let i = 0; i < 40 && fake.closedAt.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100))

    console.log(`SMTP greeting+silence: returned after ${elapsed}ms, socket closed ${fake.closedAt.length ? fake.closedAt[0] - started : 'never'}ms after start`)
    assert.equal(fake.closedAt.length, 1, 'the client did not close its connection')
  })

  it('failures are logged without host, user, password or message text', async () => {
    const fake = await fakeSmtp(false)

    fakes.push(fake)
    configure(fake.port)
    output.length = 0
    await deliverAlert('EMAIL', 'SENSITIVE-MESSAGE-TEXT')

    const logged = output.join('')

    assert.match(logged, /ALERT/)
    for (const secret of [SECRET_PASS, 'smtp-user-xyz', '127.0.0.1', 'SENSITIVE-MESSAGE-TEXT', 'to@example.test']) assert.ok(!logged.includes(secret), `log leaked "${secret}"`)
  })

  it('withDeadline: rejects at the deadline, honours an abort signal and ignores a late result', async () => {
    const never = new Promise<never>(() => undefined)
    let late!: (value: string) => void
    const slow = new Promise<string>((resolve) => (late = resolve))
    const started = Date.now()

    await assert.rejects(withDeadline(never, 150), EmailDeliveryTimeoutError)
    assert.ok(Date.now() - started < 600)

    const controller = new AbortController()
    const aborted = withDeadline(never, 5000, controller.signal)

    controller.abort()
    await assert.rejects(aborted, EmailDeliveryTimeoutError)
    await assert.rejects(withDeadline(slow, 100), EmailDeliveryTimeoutError)
    late('too late') // não pode causar rejeição não tratada
    assert.equal(await withDeadline(Promise.resolve('ok'), 100), 'ok')
  })
})
