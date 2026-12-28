/**
 * Verificação em NAVEGADOR REAL da 01C.12B-5 (execução manual; NÃO faz parte de `npm test`):
 *   npx tsx tests/e2e/browserAlertDelivery.e2e.ts
 * Variáveis: FRONTEND_DIR (build do frontend feito com NEXT_PUBLIC_BACKEND_URL=http://127.0.0.1:3721), SCREEN_DIR (capturas),
 * BROWSER (caminho do Edge/Chrome). Sobe PostgreSQL e Redis DESCARTÁVEIS (startTestInfra), o backend real em 127.0.0.1:3721 e
 * `next start` em 127.0.0.1:3720; dirige o navegador por CDP (WebSocket nativo do Node, sem dependências). Nada de
 * desenvolvimento é tocado e nenhum provedor real é contatado (as entregas são linhas do banco).
 */
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startTestInfra } from '../helpers/testInfra'

const FRONT = 'http://127.0.0.1:3720'
const BACK_PORT = 3721
const CDP_PORT = 9341
const FRONTEND_DIR = process.env.FRONTEND_DIR ?? path.join(os.tmpdir(), 'e2e-frontend')
const SCREEN_DIR = process.env.SCREEN_DIR ?? path.join(os.tmpdir(), 'e2e-screens')
const BROWSER = process.env.BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const PASSWORD = 'E2e-Password-1234'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const children: ChildProcess[] = []
const results: string[] = []
const ok = (name: string) => {
  results.push(name)
  console.log(`PASS ${name}`)
}

class Cdp {
  private id = 0
  private pending = new Map<number, (value: any) => void>()
  private handlers: ((method: string, params: any) => void)[] = []

  private constructor(private ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))

      if (message.id && this.pending.has(message.id)) {
        this.pending.get(message.id)!(message)
        this.pending.delete(message.id)
      } else if (message.method) this.handlers.forEach((h) => h(message.method, message.params))
    })
  }

  static async connect(): Promise<Cdp> {
    let targets: any[] = []

    for (let i = 0; i < 60 && targets.length === 0; i++) {
      try {
        targets = ((await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()) as any[]).filter((t) => t.type === 'page')
      } catch {
        await sleep(250)
      }
    }

    const ws = new WebSocket(targets[0].webSocketDebuggerUrl)

    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve)
      ws.addEventListener('error', reject)
    })

    return new Cdp(ws)
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = ++this.id

    this.ws.send(JSON.stringify({ id, method, params }))

    return new Promise((resolve) => this.pending.set(id, resolve)).then((m: any) => {
      if (m.error) throw new Error(`${method}: ${m.error.message}`)

      return m.result
    })
  }

  on(handler: (method: string, params: any) => void) {
    this.handlers.push(handler)
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })

    if (result.exceptionDetails) throw new Error(`eval failed: ${result.exceptionDetails.text} ${expression.slice(0, 80)}`)

    return result.result.value as T
  }

  async waitFor(expression: string, label: string, ms = 30_000) {
    const limit = Date.now() + ms

    while (Date.now() < limit) {
      if (await this.eval<boolean>(`Boolean(${expression})`).catch(() => false)) return
      await sleep(150)
    }

    throw new Error(`timeout waiting for ${label}`)
  }

  async goto(url: string) {
    await this.send('Page.navigate', { url })
    await sleep(400)
  }

  async shot(name: string, width: number, height: number) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 })
    await sleep(300)

    const { data } = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })

    writeFileSync(path.join(SCREEN_DIR, `${name}.png`), Buffer.from(data, 'base64'))
  }
}

const spawnTracked = (command: string, args: string[], env: Record<string, string>, cwd: string) => {
  const child = spawn(command, args, { cwd, env: { ...(process.env as Record<string, string>), ...env }, stdio: ['ignore', 'pipe', 'pipe'] })

  children.push(child)
  child.stdout?.on('data', () => undefined)
  child.stderr?.on('data', () => undefined)

  return child
}

async function main() {
  mkdirSync(SCREEN_DIR, { recursive: true })

  const infra = await startTestInfra()
  const profile = mkdtempSync(path.join(os.tmpdir(), 'monitorae-e2e-profile-'))

  Object.assign(process.env, { NODE_ENV: 'test', DATABASE_URL: infra.databaseUrl, REDIS_URL: infra.redisUrl, AUTH_TOKEN_SECRET: infra.authSecret, AUTH_TOKEN_TTL_SECONDS: '3600', CORS_ORIGINS: FRONT })

  const { prisma } = await import('../../src/lib/prisma')
  const store = await import('../../src/services/alertDeliveryStore')
  const app = await (await import('../../src/app')).buildApp({ logger: false })

  await app.listen({ port: BACK_PORT, host: '127.0.0.1' })

  try {
    spawnTracked(process.execPath, [path.join(FRONTEND_DIR, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', '3720', '-H', '127.0.0.1'], {}, FRONTEND_DIR)
    for (let i = 0; i < 60; i++) {
      if (await fetch(FRONT).then((r) => r.ok, () => false)) break
      await sleep(500)
    }

    spawnTracked(BROWSER, [`--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${profile}`, '--headless=new', '--no-first-run', '--disable-gpu', 'about:blank'], {}, os.tmpdir())

    const cdp = await Cdp.connect()

    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Network.enable')
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }) // sem isto o headless pode reportar a aba como oculta (o polling pausa de propósito)

    const register = async (email: string, name: string) => {
      await cdp.goto(FRONT)
      await cdp.waitFor(`document.querySelector('.auth-tabs')`, 'auth form')
      await cdp.eval(`[...document.querySelectorAll('.auth-tabs button')].find((b) => b.textContent === 'Register').click()`)
      await cdp.waitFor(`document.querySelector('input[name=name]')`, 'register form')

      const fill = (selector: string, value: string) =>
        cdp.eval(`(() => { const el = document.querySelector('${selector}'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event('input', { bubbles: true })); return true })()`)

      await fill('input[name=name]', name)
      await fill('input[name=email]', email)
      await fill('input[name=password]', PASSWORD)
      await cdp.eval(`document.querySelector('.auth-form button[type=submit]').click()`)
      await cdp.waitFor(`document.body.innerText.includes('Signed in as ${email}')`, 'signed in')
    }
    const logout = async () => {
      await cdp.eval(`[...document.querySelectorAll('button')].find((b) => b.textContent === 'Logout').click()`)
      await cdp.waitFor(`document.querySelector('.auth-tabs')`, 'logged out')
    }
    const rows = () => cdp.eval<{ label: string; text: string }[]>(`[...document.querySelectorAll('[data-testid=alert-row]')].map((r) => ({ label: r.dataset.deliveryLabel, text: r.innerText }))`)

    // ---- A: cadastro/login pelo navegador, dados semeados no banco descartável
    await register('alice@example.test', 'Alice')
    ok('login: registration and sign-in through the real UI')

    const alice = await prisma.user.findUniqueOrThrow({ where: { email: 'alice@example.test' } })
    const mk = (name: string) => prisma.endpoint.create({ data: { userId: alice.id, name, url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'DOWN' } })
    const ep = await mk('Checkout API')
    const empty = await mk('Empty monitor')
    const mkDelivery = async (channel: string, type: string, skippedReason?: string) => {
      const alert = await prisma.alert.create({ data: { endpointId: ep.id, channel, type, message: `Checkout API (https://api.example.com) is ${type}` } })

      return store.createDelivery(prisma, { alertId: alert.id, endpointId: ep.id, userId: alice.id, channel: channel as never, skippedReason })
    }
    const sentD = await mkDelivery('DISCORD', 'UP_AGAIN')
    const retryD = await mkDelivery('EMAIL', 'DOWN')
    const failedD = await mkDelivery('TELEGRAM', 'DOWN')
    const unknownD = await mkDelivery('DISCORD', 'DOWN')
    await mkDelivery('TELEGRAM', 'UP_AGAIN', 'CHANNEL_NOT_CONFIGURED')
    const pendingD = await mkDelivery('DISCORD', 'HIGH_LATENCY')
    await prisma.alert.create({ data: { endpointId: ep.id, channel: 'DISCORD', type: 'DOWN', message: 'Old inline alert (sent)', sent: true, sentAt: new Date('2026-01-02T03:04:05Z'), createdAt: new Date('2026-01-02T03:04:00Z') } })
    await prisma.alert.create({ data: { endpointId: ep.id, channel: 'EMAIL', type: 'DOWN', message: 'Old inline alert (not confirmed)', sent: false, createdAt: new Date('2026-01-01T03:04:00Z') } })

    await prisma.$executeRawUnsafe(`UPDATE "AlertDelivery" SET "nextAttemptAt" = now() + interval '1 hour' WHERE "id" = '${pendingD.id}'`)

    const claimed = await store.claimDue(prisma, { limit: 10, claimedBy: 'e2e', leaseMs: 3_600_000 })
    const token = (id: string) => claimed.find((c) => c.id === id)!.claimToken!

    for (const d of [sentD, retryD, failedD, unknownD]) await store.beginAttempt(prisma, { id: d.id, claimToken: token(d.id) })

    await store.completeSent(prisma, { id: sentD.id, claimToken: token(sentD.id) })
    await store.completeRetry(prisma, { id: retryD.id, claimToken: token(retryD.id), errorCode: 'HTTP_503', httpStatus: 503, retryAt: new Date(Date.now() + 3_600_000) })
    await store.completeFailed(prisma, { id: failedD.id, claimToken: token(failedD.id), errorCode: 'HTTP_404', httpStatus: 404 })
    await store.completeRetry(prisma, { id: unknownD.id, claimToken: token(unknownD.id), errorCode: 'OUTCOME_UNKNOWN', retryAt: new Date(Date.now() + 3_600_000) })

    // ---- dashboard
    await cdp.goto(FRONT)
    await cdp.waitFor(`document.body.innerText.includes('Checkout API')`, 'dashboard monitors')
    await cdp.shot('01-dashboard-desktop', 1280, 900)
    ok('dashboard: lists the monitors after login')

    // ---- detalhe do monitor
    await cdp.goto(`${FRONT}/endpoints/${ep.id}`)
    await cdp.waitFor(`document.querySelectorAll('[data-testid=alert-row]').length === 8`, 'eight alert rows')

    const all = await rows()
    const find = (label: string, needle: string) => all.find((r) => r.label === label && r.text.includes(needle))

    assert.ok(find('Delivered', 'Accepted by provider'), 'delivered row shows the acceptance time')
    assert.ok(find('Retry scheduled', 'Attempt 1 of 6') && find('Retry scheduled', 'Next attempt:') && find('Retry scheduled', 'Provider temporarily unavailable'), 'retry row')
    assert.ok(find('Retry scheduled', 'may still arrive'), 'unknown outcome is not presented as failure or confirmation')
    assert.ok(find('Failed', 'Notification destination not found') && !find('Failed', 'Next attempt'), 'permanent failure')
    assert.ok(find('Not configured', 'Notification channel is not configured'), 'unconfigured channel')
    assert.ok(find('Pending', 'Waiting to be delivered'), 'pending')
    assert.ok(all.some((r) => r.label === 'Delivered' && r.text.includes('legacy')) && all.some((r) => r.label === 'Not confirmed' && r.text.includes('No automatic retry')), 'legacy rows')
    assert.ok(!all.some((r) => /claim|seq\b/i.test(r.text)), 'no internal data on screen')
    await cdp.shot('02-detail-desktop', 1280, 1100)
    await cdp.shot('03-detail-mobile', 390, 900)
    ok('detail: delivered / retry scheduled / unknown outcome / failed / not configured / pending / legacy rendered')

    const overflow = await cdp.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)

    assert.equal(overflow, false, 'no horizontal overflow on mobile')
    ok('layout: no horizontal overflow at 390px')

    // ---- atualização automática: o retry termina enquanto a página está aberta
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false })

    const [c2] = await store.claimDue(prisma, { limit: 1, claimedBy: 'e2e', leaseMs: 3_600_000, now: new Date(Date.now() + 2 * 3_600_000) })

    await store.beginAttempt(prisma, { id: c2.id, claimToken: c2.claimToken!, now: new Date(Date.now() + 2 * 3_600_000) })
    await store.completeSent(prisma, { id: c2.id, claimToken: c2.claimToken! })
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid=alert-row]')].filter((r) => r.dataset.deliveryLabel === 'Delivered' && !r.innerText.includes('legacy')).length === 2`, 'automatic refresh shows the new delivery', 40_000)
    await cdp.shot('04-detail-after-refresh', 1280, 1100)
    ok('refresh: an in-progress delivery updates on screen without reloading')

    // ---- estado vazio e erro de API
    await cdp.goto(`${FRONT}/endpoints/${empty.id}`)
    await cdp.waitFor(`document.body.innerText.includes('No alerts yet.')`, 'empty alerts state')
    await cdp.shot('05-detail-empty', 1280, 700)
    ok('empty state: "No alerts yet."')

    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `*/api/endpoints/${ep.id}*`, requestStage: 'Response' }] })
    cdp.on((method, params) => {
      if (method === 'Fetch.requestPaused') void cdp.send('Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 500, responseHeaders: [{ name: 'Access-Control-Allow-Origin', value: FRONT }, { name: 'Access-Control-Allow-Credentials', value: 'true' }], body: Buffer.from('{"success":false,"error":"boom Error: stack at secret"}').toString('base64') }).catch(() => undefined)
    })
    await cdp.goto(`${FRONT}/endpoints/${ep.id}`)
    await cdp.waitFor(`document.querySelector('.error-box')`, 'error box')
    assert.ok(!(await cdp.eval<string>(`document.body.innerText`)).includes('stack at secret'))
    await cdp.shot('06-detail-api-error', 1280, 600)
    await cdp.send('Fetch.disable')
    ok('API error: friendly error, no raw backend text')

    // ---- isolamento: outra conta tenta abrir o monitor da Alice
    await cdp.goto(FRONT)
    await cdp.waitFor(`document.body.innerText.includes('Signed in as alice@example.test')`, 'alice signed in')
    await logout()
    await register('bob@example.test', 'Bob')
    await cdp.goto(`${FRONT}/endpoints/${ep.id}`)
    await cdp.waitFor(`document.body.innerText.includes('Endpoint not found')`, 'bob gets not found')
    assert.ok(!(await cdp.eval<string>(`document.body.innerText`)).includes('Checkout API') && !(await cdp.eval<string>(`document.documentElement.innerHTML`)).includes(failedD.id))
    await cdp.shot('07-isolation-bob', 1280, 600)
    ok('isolation: another user gets "Endpoint not found" and no delivery data')

    // ---- sessão encerrada
    await cdp.goto(FRONT)
    await cdp.waitFor(`document.body.innerText.includes('Signed in as bob@example.test')`, 'bob signed in')
    await logout()
    await cdp.goto(`${FRONT}/endpoints/${ep.id}`)
    await cdp.waitFor(`document.body.innerText.includes('Sign in to view this endpoint')`, 'signed out message')
    ok('session: signed-out visitors cannot see the monitor')

    console.log(`\nE2E OK: ${results.length} checks. Screenshots in ${SCREEN_DIR}`)
  } finally {
    await app.close().catch(() => undefined)
    await prisma.$disconnect().catch(() => undefined)
    for (const child of children) if (child.exitCode === null) child.kill()
    await sleep(500)
    try {
      rmSync(profile, { recursive: true, force: true })
    } catch {
      // perfil preso no Windows: temporário
    }

    infra.cleanup()
  }
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error('E2E FAILED:', error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
