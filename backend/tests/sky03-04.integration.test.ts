/**
 * 01C.11 — SKY-03 (ordenação e validade dos checks) e SKY-04 (reconciliação BullMQ contra a API), com Redis e Postgres
 * DESCARTÁVEIS, num único arquivo para compartilhar UMA infraestrutura (menos contêineres = suíte completa mais estável).
 * REAL: Postgres, Redis, BullMQ, Prisma, Fastify (rotas POST/PUT/DELETE e check manual), processor do worker, runner e
 * reconciliador. SIMULADO: só `outboundHttp.request` (o monitor responde o que o teste manda; o webhook do Discord é
 * capturado). Os interleavings são forçados com BARREIRAS determinísticas (portões em `mock.method`); nenhum teste usa sleep
 * para ordenar eventos: cada passo espera uma condição observável (requisição iniciada, transação bloqueada no lock da
 * linha, relógio do banco avançado, método da fila chamado).
 *
 * Parte SKY-04 — mapa dos pontos de `reconcileSchedules`: [1] lê agendamentos -> [2] lê monitores -> [3] `getRepeatableJobs`
 * (fim do plano) -> [4] relê/upserta/remove cada item.
 */
import assert from 'node:assert/strict'
import { PrismaClient } from '@prisma/client'
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { outboundHttp } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/FAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const URL_OK = 'https://api.example.com/health'
const response = (status: number) => ({ status, statusText: '', headers: {}, body: Buffer.from('x'), truncated: false })
/** Intervalo curto entre consultas de uma condição (polling de condição observável, não espera de tempo fixo). */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 2))

type Gate = { promise: Promise<void>; release: () => void }
const gate = (): Gate => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))

  return { promise, release }
}

let t: TestApp
let runner: typeof import('../src/services/healthCheckRunner')
let processor: typeof import('../src/workers/healthCheckProcessor')
let queue: typeof import('../src/workers/healthCheckQueue').healthCheckQueue
let scheduler: typeof import('../src/workers/scheduler')

before(async () => {
  if (skip) return

  t = await startTestApp()
  runner = await import('../src/services/healthCheckRunner')
  processor = await import('../src/workers/healthCheckProcessor')
  queue = (await import('../src/workers/healthCheckQueue')).healthCheckQueue
  scheduler = await import('../src/workers/scheduler')
  await processor.healthCheckWorker.waitUntilReady()

  // Guarda: o Prisma (singleton) TEM de apontar para o banco descartável. Importá-lo antes de `startTestApp` o ligaria ao
  // banco de desenvolvimento do .env e os testes gravariam lá (aconteceu na primeira versão deste arquivo).
  const probe = new PrismaClient({ datasources: { db: { url: t.infra.databaseUrl } } })

  try {
    const started = (client: { $queryRaw: PrismaClient['$queryRaw'] }) => (client.$queryRaw`SELECT pg_postmaster_start_time()::text AS started` as Promise<{ started: string }[]>)

    assert.deepEqual(await started(t.prisma), await started(probe), 'the Prisma client is NOT bound to the disposable database')
  } finally {
    await probe.$disconnect()
  }
})
after(async () => {
  await processor?.closeHealthCheckWorker()

  if (!skip) await t?.teardown()
})

// =====================================================================================================================
// SKY-03
// =====================================================================================================================
type Plan = { status?: number; hold?: Gate; reached: Gate; fail?: Error }
const plan = (status: number, hold = false): Plan => ({ status, hold: hold ? gate() : undefined, reached: gate() })

let plans: Plan[] = []
let calls = 0
let posts: string[] = []
let onDiscord: (() => void) | undefined
const saved = { ...process.env }

/** Define as respostas do monitor, na ordem das requisições, e zera o contador. */
const use = (...next: Plan[]) => {
  plans = next
  calls = 0
}
const monitor = (userId: string, extra: Record<string, unknown> = {}) =>
  t.prisma.endpoint.create({ data: { userId, name: 'ordering', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP', ...extra } })
const run = async (id: string, signal?: AbortSignal) => runner.processEndpointHealthCheck(await t.prisma.endpoint.findUniqueOrThrow({ where: { id } }), signal)
const snapshot = async (id: string) => {
  const endpoint = await t.prisma.endpoint.findUniqueOrThrow({ where: { id } })

  return {
    status: endpoint.currentStatus,
    lastCheckedAt: endpoint.lastCheckedAt,
    history: await t.prisma.healthCheck.findMany({ where: { endpointId: id }, orderBy: { checkedAt: 'asc' } }),
    incidents: await t.prisma.incident.count({ where: { endpointId: id } }),
    open: await t.prisma.incident.count({ where: { endpointId: id, resolvedAt: null } }),
    alerts: (await t.prisma.alert.findMany({ where: { endpointId: id }, orderBy: { createdAt: 'asc' } })).map((alert) => alert.type),
  }
}
/** Espera o relógio do Postgres passar do instante dado (sem dormir um tempo fixo): garante observações em ms distintos. */
const waitClockPast = async (since: Date) => {
  for (;;) {
    const [{ now }] = await t.prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`

    if (now.getTime() > since.getTime()) return

    await tick()
  }
}
/** Espera até haver uma transação do runner bloqueada no lock da linha do monitor (condição real do Postgres). */
const waitUntilBlockedOnLock = async () => {
  for (;;) {
    const [{ waiting }] = await t.prisma.$queryRaw<{ waiting: bigint }[]>`SELECT count(*) AS waiting FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`

    if (waiting > 0n) return

    await tick()
  }
}
const holdRowLock = async (endpointId: string) => {
  const locked = gate()
  const release = gate()
  const holder = t.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Endpoint" WHERE "id" = ${endpointId} FOR UPDATE`
    locked.release()
    await release.promise
  }, { timeout: 30000, maxWait: 30000 })

  await locked.promise

  return { release: release.release, done: holder }
}

describe('SKY-03: an older observation cannot overwrite a newer state', { skip }, () => {
  beforeEach(() => {
    use()
    posts = []
    onDiscord = undefined
    Object.assign(process.env, { ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })
    mock.method(outboundHttp, 'request', async (options: { url: string; body?: string }) => {
      if (options.url.includes('discord.com')) {
        posts.push(JSON.parse(String(options.body)).content)
        onDiscord?.()

        return response(204)
      }

      const current = plans[calls++]

      current?.reached.release()

      if (current?.hold) await current.hold.promise
      if (current?.fail) throw current.fail

      return response(current?.status ?? 200)
    })
  })
  afterEach(async () => {
    mock.restoreAll()
    process.env = { ...saved }
    await t?.prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS audit_fail_t ON "Incident"')
  })

  it('1: check A (DOWN) starts first and finishes last; check B (UP) is newer: status stays UP, no incident, no alert, no Discord post', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const [a, b] = [plan(500, true), plan(200)]

    use(a, b)

    const checkA = run(endpoint.id)

    await a.reached.promise

    const startedBefore = (await t.prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0].now

    await waitClockPast(startedBefore)

    const resultB = await run(endpoint.id)
    const afterB = await snapshot(endpoint.id)

    a.hold!.release()

    const resultA = await checkA
    const finalState = await snapshot(endpoint.id)

    assert.equal(resultB?.stale, undefined, 'the newest observation must be applied')
    assert.equal(resultA?.stale, true, 'the older observation must be flagged stale')
    assert.equal(finalState.status, 'UP')
    assert.deepEqual([finalState.incidents, finalState.open, finalState.alerts, posts.length], [0, 0, [], 0])
    assert.deepEqual(finalState.lastCheckedAt, afterB.lastCheckedAt, 'a stale result advanced lastCheckedAt')
    // Histórico: as duas observações existem e estão ordenadas pela ordem de INÍCIO (A antes de B), não de gravação.
    assert.deepEqual(finalState.history.map((check) => check.isUp), [false, true])
    assert.ok(finalState.history[0].checkedAt.getTime() < finalState.history[1].checkedAt.getTime())
    assert.equal(finalState.lastCheckedAt?.getTime(), finalState.history[1].checkedAt.getTime(), 'lastCheckedAt is the newest APPLIED observation')
  })

  it('1b: the mirror case, an older UP finishing after a newer DOWN, cannot resolve the incident or send UP_AGAIN', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const [a, b] = [plan(200, true), plan(500)]

    use(a, b)

    const checkA = run(endpoint.id)

    await a.reached.promise
    await waitClockPast((await t.prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0].now)
    await run(endpoint.id)
    a.hold!.release()
    await checkA

    const finalState = await snapshot(endpoint.id)

    assert.equal(finalState.status, 'DOWN')
    assert.deepEqual([finalState.incidents, finalState.open, finalState.alerts, posts.length], [1, 1, ['DOWN'], 1])
  })

  it('2: manual check (real route) racing a scheduled job (real processor): the newer observation wins whichever finishes first', async () => {
    const { tab, userId } = await t.register()
    const endpoint = await monitor(userId)
    const [manual, scheduled] = [plan(500, true), plan(200)]

    use(manual, scheduled)

    const manualRequest = tab.req('POST', `/api/endpoints/${endpoint.id}/check`, { body: {} })

    await manual.reached.promise
    await waitClockPast((await t.prisma.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`)[0].now)

    const job = { id: `repeat:health-check-${endpoint.id}:1`, data: { endpointId: endpoint.id }, opts: { repeat: { every: 60_000 } }, timestamp: Date.now() }

    await processor.processHealthCheckJob(job as never)
    manual.hold!.release()

    const manualResponse = await manualRequest
    const finalState = await snapshot(endpoint.id)

    assert.equal(manualResponse.statusCode, 201, 'the manual check still answers with the observation it made')
    assert.equal(finalState.status, 'UP')
    assert.deepEqual([finalState.incidents, finalState.alerts, posts.length], [0, [], 0])
    assert.equal(finalState.history.length, 2)
  })

  it('3: equal timestamps: the first to commit wins, the second is discarded; no flip-flop and exactly one incident and one alert', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const fixed = new Date()
    const original = t.prisma.$queryRaw.bind(t.prisma) as (...args: unknown[]) => Promise<unknown>

    mock.method(t.prisma, '$queryRaw', (strings: TemplateStringsArray, ...values: unknown[]) =>
      strings[0].includes('clock_timestamp') ? Promise.resolve([{ now: fixed }]) : original(strings, ...values))
    use(plan(500), plan(200))

    const first = await run(endpoint.id)
    const second = await run(endpoint.id)
    const finalState = await snapshot(endpoint.id)

    assert.equal(first?.stale, undefined)
    assert.equal(second?.stale, true)
    assert.equal(finalState.status, 'DOWN')
    assert.deepEqual([finalState.incidents, finalState.open, finalState.alerts], [1, 1, ['DOWN']])
    assert.equal(finalState.lastCheckedAt?.getTime(), fixed.getTime())
  })

  it('3b: observations one millisecond apart are ordered strictly; the boundary of the rule is exact', async () => {
    const base = new Date('2030-01-01T00:00:00.000Z')

    assert.equal(runner.isStale(new Date(base.getTime() + 1), base), false)
    assert.equal(runner.isStale(base, base), true)
    assert.equal(runner.isStale(new Date(base.getTime() - 1), base), true)
    assert.equal(runner.isStale(base, null), false, 'a monitor never checked accepts the first observation')

    const { userId } = await t.register()
    const endpoint = await monitor(userId, { lastCheckedAt: new Date(Date.now() - 3_600_000) }) // legado: último check há 1 h

    use(plan(500))
    assert.equal((await run(endpoint.id))?.stale, undefined, 'a legitimate check after a legacy lastCheckedAt is applied')
    assert.equal((await snapshot(endpoint.id)).status, 'DOWN')

    const futureEndpoint = await monitor(userId, { lastCheckedAt: new Date(Date.now() + 3_600_000) }) // uma observação "mais nova" já aplicada

    use(plan(500))
    assert.equal((await run(futureEndpoint.id))?.stale, true)
    assert.equal((await snapshot(futureEndpoint.id)).status, 'UP')
  })

  it('4: lease lost while the transaction waits for the row lock: nothing is persisted (no status, incident, alert, history or lastCheckedAt)', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const before = await snapshot(endpoint.id)
    const holder = await holdRowLock(endpoint.id)
    const controller = new AbortController()

    use(plan(500))

    const pending = run(endpoint.id, controller.signal).then(() => 'completed', (error: unknown) => (error instanceof runner.CheckDiscardedError ? 'discarded' : `error: ${String(error)}`))

    await waitUntilBlockedOnLock() // runHealthCheck terminou e a transação já está esperando o lock
    controller.abort()
    holder.release()
    await holder.done

    assert.equal(await pending, 'discarded')

    const finalState = await snapshot(endpoint.id)

    assert.deepEqual([finalState.status, finalState.history.length, finalState.incidents, finalState.alerts, posts.length], ['UP', 0, 0, [], 0])
    assert.deepEqual(finalState.lastCheckedAt, before.lastCheckedAt)
  })

  it('5: abort between persisting the history and the status transaction: the whole result is discarded', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const controller = new AbortController()
    const transaction = t.prisma.$transaction.bind(t.prisma) as (...args: unknown[]) => Promise<unknown>

    // O HealthCheck já foi gravado quando a transação de status é pedida: o lease se perde exatamente nessa fronteira.
    mock.method(t.prisma, '$transaction', (...args: unknown[]) => {
      controller.abort()

      return transaction(...args)
    })
    use(plan(500))
    await assert.rejects(run(endpoint.id, controller.signal), runner.CheckDiscardedError)

    const finalState = await snapshot(endpoint.id)

    assert.deepEqual([finalState.status, finalState.history.length, finalState.incidents, finalState.alerts, posts.length], ['UP', 0, 0, [], 0])
  })

  it('5b: abort after the status transaction committed (during delivery): state is coherent and complete (residual window, documented)', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const controller = new AbortController()

    // O sinal só é abortado quando a entrega começa, isto é, depois do commit: é a janela residual documentada.
    onDiscord = () => controller.abort()
    use(plan(500))
    await run(endpoint.id, controller.signal).catch(() => undefined)

    const finalState = await snapshot(endpoint.id)

    assert.deepEqual([finalState.status, finalState.incidents, finalState.open], ['DOWN', 1, 1])
    assert.deepEqual(finalState.alerts, ['DOWN'])
    assert.equal(finalState.history.length, 1)
  })

  it('6: a crash while persisting (the incident insert fails) leaves no partial state and does not advance lastCheckedAt; the next check is applied', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    await t.prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION audit_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated insert failure'; END $$ LANGUAGE plpgsql`)
    await t.prisma.$executeRawUnsafe('CREATE TRIGGER audit_fail_t BEFORE INSERT ON "Incident" FOR EACH ROW EXECUTE FUNCTION audit_fail()')
    use(plan(500))
    await assert.rejects(run(endpoint.id))

    const crashed = await snapshot(endpoint.id)

    assert.deepEqual([crashed.status, crashed.incidents, crashed.alerts, crashed.lastCheckedAt], ['UP', 0, [], null])

    await t.prisma.$executeRawUnsafe('DROP TRIGGER audit_fail_t ON "Incident"')
    use(plan(500))
    assert.equal((await run(endpoint.id))?.stale, undefined)
    assert.deepEqual(await snapshot(endpoint.id).then((s) => [s.status, s.incidents, s.alerts]), ['DOWN', 1, ['DOWN']])
  })

  it('7: a request that times out or fails is a legitimate DOWN observation and is applied normally', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const failing = plan(0)

    failing.fail = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    use(failing)
    assert.equal((await run(endpoint.id))?.stale, undefined)
    assert.deepEqual(await snapshot(endpoint.id).then((s) => [s.status, s.incidents, s.alerts]), ['DOWN', 1, ['DOWN']])
  })

  it('8: compatibility: sequential legitimate checks (UP, DOWN, DOWN, UP, DOWN) keep exact incident/alert semantics and ordered history', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    for (const status of [200, 500, 500, 200, 500]) {
      const before = await snapshot(endpoint.id)

      if (before.lastCheckedAt) await waitClockPast(before.lastCheckedAt)

      use(plan(status))
      calls = 0
      assert.equal((await run(endpoint.id))?.stale, undefined)
    }

    const finalState = await snapshot(endpoint.id)

    assert.equal(finalState.status, 'DOWN')
    assert.deepEqual(finalState.history.map((check) => check.isUp), [true, false, false, true, false])
    assert.deepEqual(finalState.alerts, ['DOWN', 'UP_AGAIN', 'DOWN'])
    assert.deepEqual([finalState.incidents, finalState.open], [2, 1])
    assert.equal(posts.length, 3)

    const times = finalState.history.map((check) => check.checkedAt.getTime())

    assert.deepEqual(times, [...times].sort((x, y) => x - y))
  })
})

// =====================================================================================================================
// SKY-04
// =====================================================================================================================
const rounds = () => scheduler.reconcileSchedules({ includeLegacy: false })
const schedulerOf = async (id: string) => (await queue.getJobSchedulers()).find((entry) => entry?.key === scheduler.schedulerId(id))
const schedulersOf = async (id: string) => (await queue.getJobSchedulers()).filter((entry) => entry?.key === scheduler.schedulerId(id)).length
const pendingOf = async (id: string) => (await queue.getJobs(['delayed', 'waiting', 'prioritized'])).filter((job) => job.data.endpointId === id).length
const row = (id: string) => t.prisma.endpoint.findUniqueOrThrow({ where: { id } })
const create = (userId: string, name: string, interval: number) =>
  t.prisma.endpoint.create({ data: { userId, name, url: URL_OK, expectedStatus: [200], interval, timeout: 5000 } })
const post = async (tab: { req: Function }, name: string, interval: number) => (await tab.req('POST', '/api/endpoints', { body: { name, url: URL_OK, interval } })).json().data.id as string
const expectConsistent = async (id: string) => {
  const endpoint = await row(id)

  assert.equal((await schedulerOf(id))?.every, endpoint.interval * 1000, `scheduler of ${id} diverges from the database`)
  assert.equal(await schedulersOf(id), 1)
  assert.equal(await pendingOf(id), 1, 'duplicate or missing pending job')
}
/** Roda `action` uma vez, na PRIMEIRA chamada do método da fila (antes ou depois da chamada original). */
const hookOnce = (method: 'getJobSchedulers' | 'getRepeatableJobs' | 'upsertJobScheduler' | 'removeJobScheduler', when: 'before' | 'after', action: () => Promise<void>, match?: (args: unknown[]) => boolean) => {
  const original = (queue[method] as Function).bind(queue)
  let done = false

  mock.method(queue, method as never, async (...args: unknown[]) => {
    const applies = !done && (!match || match(args))

    if (applies) done = true
    if (applies && when === 'before') await action()

    const value = await original(...args)

    if (applies && when === 'after') await action()

    return value
  })
}

describe('SKY-04 R1: a reconciliation with a stale snapshot never removes the schedule of a live monitor', { skip }, () => {
  beforeEach(async () => {
    await t.prisma.endpoint.updateMany({ data: { isActive: false } }) // monitores de testes anteriores não entram nos planos
    await queue.obliterate({ force: true })
  })
  afterEach(() => mock.restoreAll())

  it('1: POST concurrent with the planning (monitor created and scheduled by the real route while the plan is being read)', async () => {
    const { tab } = await t.register()
    const other = await post(tab, 'other', 90)
    let created = ''

    await rounds()
    hookOnce('getJobSchedulers', 'before', async () => { created = await post(tab, 'new', 120) })

    const result = await rounds()

    assert.deepEqual(result.removeSchedulers, [], 'a live monitor was classified as orphan')
    await expectConsistent(created)
    await expectConsistent(other)
  })

  it('2: stale plan: the monitor was an orphan in the snapshot but became active before the removal (revalidation at apply time)', async () => {
    const { userId } = await t.register()
    const stale = await create(userId, 'stale', 60)

    await scheduler.addEndpointJob(stale)
    await t.prisma.endpoint.update({ where: { id: stale.id }, data: { isActive: false } }) // o plano o enxerga como órfão
    // Barreira [3]: o plano já foi calculado; "antes" de aplicar, o monitor volta a estar ativo (snapshot velho).
    hookOnce('getRepeatableJobs', 'after', async () => { await t.prisma.endpoint.update({ where: { id: stale.id }, data: { isActive: true } }) })

    const result = await scheduler.reconcileSchedules({ includeLegacy: true })

    assert.deepEqual(result.removeSchedulers, [scheduler.schedulerId(stale.id)], 'the plan really was stale')
    await expectConsistent(stale.id)
  })

  it('3: stale plan whose interval also changed: the kept schedule is corrected to the current interval', async () => {
    const { userId } = await t.register()
    const stale = await create(userId, 'stale-interval', 60)

    await scheduler.addEndpointJob(stale)
    await t.prisma.endpoint.update({ where: { id: stale.id }, data: { isActive: false } })
    hookOnce('getRepeatableJobs', 'after', async () => { await t.prisma.endpoint.update({ where: { id: stale.id }, data: { isActive: true, interval: 300 } }) })
    await scheduler.reconcileSchedules({ includeLegacy: true })
    await expectConsistent(stale.id)
    assert.equal((await schedulerOf(stale.id))?.every, 300_000)
  })

  it('4: DELETE concurrent with the reconciliation (after the plan, before applying): no schedule is left for the deleted monitor and others are untouched', async () => {
    const { tab } = await t.register()
    const doomed = await post(tab, 'doomed', 60)
    const survivor = await post(tab, 'survivor', 75)

    await t.prisma.endpoint.update({ where: { id: doomed }, data: { interval: 61 } }) // o plano pede "update" para ele
    hookOnce('getRepeatableJobs', 'after', async () => { assert.equal((await tab.req('DELETE', `/api/endpoints/${doomed}`)).statusCode, 200) })
    await scheduler.reconcileSchedules({ includeLegacy: true })

    assert.equal(await schedulersOf(doomed), 0)
    assert.equal(await pendingOf(doomed), 0)
    await expectConsistent(survivor)
  })

  it('5: DELETE between the reconciler read and its upsert (01C.9 behaviour preserved): the upsert is compensated', async () => {
    const { tab, userId } = await t.register()
    const victim = await create(userId, 'victim', 60)
    const reached = gate()
    const proceed = gate()

    mock.method(queue, 'upsertJobScheduler', ((original) => async (...args: unknown[]) => {
      if (String(args[0]).includes(victim.id) && proceed) {
        reached.release()
        await proceed.promise
      }

      return (original as Function)(...args)
    })(queue.upsertJobScheduler.bind(queue)) as never)

    const reconciling = rounds()

    await reached.promise
    assert.equal((await tab.req('DELETE', `/api/endpoints/${victim.id}`)).statusCode, 200)
    proceed.release()
    await reconciling

    assert.equal(await schedulersOf(victim.id), 0)
    assert.equal(await pendingOf(victim.id), 0)
  })
})

describe('SKY-04 R2: a reconciler with an old interval cannot permanently overwrite the one saved by the API', { skip }, () => {
  beforeEach(async () => {
    await t.prisma.endpoint.updateMany({ data: { isActive: false } })
    await queue.obliterate({ force: true })
  })
  afterEach(() => mock.restoreAll())

  it('6: PUT while the reconciler is stopped right before its upsert (the late upsert carries the OLD interval)', async () => {
    const { tab, userId } = await t.register()
    const monitor = await create(userId, 'r2', 60)
    const reached = gate()
    const proceed = gate()
    const original = queue.upsertJobScheduler.bind(queue)
    let first = true

    mock.method(queue, 'upsertJobScheduler', (async (...args: unknown[]) => {
      if (first && String(args[0]).includes(monitor.id)) {
        first = false
        reached.release()
        await proceed.promise
      }

      return (original as Function)(...args)
    }) as never)

    const reconciling = rounds()

    await reached.promise
    assert.equal((await tab.req('PUT', `/api/endpoints/${monitor.id}`, { body: { interval: 120 } })).statusCode, 200)
    assert.equal((await schedulerOf(monitor.id))?.every, 120_000, 'the API already scheduled the new interval')
    proceed.release()
    await reconciling

    await expectConsistent(monitor.id)
    assert.equal((await schedulerOf(monitor.id))?.every, 120_000, 'the old interval survived the late upsert')
  })

  it('7: PUT right after the reconciler upsert and before its re-read: the reconciler converges to the new interval', async () => {
    const { tab, userId } = await t.register()
    const monitor = await create(userId, 'r2-after', 60)

    hookOnce('upsertJobScheduler', 'after', async () => { await tab.req('PUT', `/api/endpoints/${monitor.id}`, { body: { interval: 180 } }) }, (args) => String(args[0]).includes(monitor.id))
    await rounds()
    await expectConsistent(monitor.id)
    assert.equal((await schedulerOf(monitor.id))?.every, 180_000)
  })

  it('8: PUT after the reconciler finished: the API upsert replaces the schedule (the reconciler does not fight it)', async () => {
    const { tab, userId } = await t.register()
    const monitor = await create(userId, 'r2-late', 60)

    await rounds()
    await tab.req('PUT', `/api/endpoints/${monitor.id}`, { body: { interval: 240 } })
    await rounds()
    await expectConsistent(monitor.id)
    assert.equal((await schedulerOf(monitor.id))?.every, 240_000)
  })

  it('9: two edits whose upserts land in the inverse order: the schedule ends with the value saved last in the database', async () => {
    const { tab, userId } = await t.register()
    const monitor = await create(userId, 'r2-two-puts', 60)

    await scheduler.addEndpointJob(monitor)

    const reached = gate()
    const proceed = gate()
    const original = queue.upsertJobScheduler.bind(queue)
    let first = true

    mock.method(queue, 'upsertJobScheduler', (async (...args: unknown[]) => {
      if (first && String(args[0]).includes(monitor.id)) {
        first = false
        reached.release()
        await proceed.promise
      }

      return (original as Function)(...args)
    }) as never)

    const firstPut = tab.req('PUT', `/api/endpoints/${monitor.id}`, { body: { interval: 100 } }) // grava 100 e fica parado no upsert

    await reached.promise
    assert.equal((await tab.req('PUT', `/api/endpoints/${monitor.id}`, { body: { interval: 200 } })).statusCode, 200) // grava 200 e agenda 200
    proceed.release()
    await firstPut

    assert.equal((await row(monitor.id)).interval, 200)
    assert.equal((await schedulerOf(monitor.id))?.every, 200_000, 'the stale upsert of the first edit won')
    await expectConsistent(monitor.id)
  })

  it('10: randomised interleavings of PUTs and reconciliations always end consistent (no dependence on favourable timing)', async () => {
    const { tab, userId } = await t.register()
    const monitors = await Promise.all([1, 2, 3, 4].map((n) => create(userId, `rnd-${n}`, 60)))

    for (let round = 0; round < 12; round += 1) {
      const work: Promise<unknown>[] = [rounds(), rounds()]

      monitors.forEach((monitor, index) => work.push(tab.req('PUT', `/api/endpoints/${monitor.id}`, { body: { interval: 61 + ((round + index) % 7) * 10 } })))
      await Promise.all(work)
    }

    await rounds()

    for (const monitor of monitors) await expectConsistent(monitor.id)
  })
})

describe('SKY-04: concurrency, failures and recovery', { skip }, () => {
  beforeEach(async () => {
    await t.prisma.endpoint.updateMany({ data: { isActive: false } })
    await queue.obliterate({ force: true })
  })
  afterEach(() => mock.restoreAll())

  it('11: two simultaneous reconciliations: exactly one schedule and one pending job per monitor; others preserved', async () => {
    const { userId } = await t.register()
    const monitors = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => create(userId, `dup-${n}`, 90)))

    await Promise.all([rounds(), rounds()])

    for (const monitor of monitors) await expectConsistent(monitor.id)
  })

  it('12: two simultaneous reconciliations while the monitors are being edited and deleted', async () => {
    const { tab, userId } = await t.register()
    const monitors = await Promise.all([1, 2, 3, 4].map((n) => create(userId, `mix-${n}`, 90)))
    const [edited, deleted, ...untouched] = monitors

    await Promise.all([
      rounds(), rounds(),
      tab.req('PUT', `/api/endpoints/${edited.id}`, { body: { interval: 150 } }),
      tab.req('DELETE', `/api/endpoints/${deleted.id}`),
    ])
    await rounds()

    await expectConsistent(edited.id)
    assert.equal((await schedulerOf(edited.id))?.every, 150_000)
    assert.equal(await schedulersOf(deleted.id), 0)
    assert.equal(await pendingOf(deleted.id), 0)

    for (const monitor of untouched) await expectConsistent(monitor.id)
  })

  it('13: Redis failing in the middle of the apply phase: the round throws, the next round recovers everything without duplicates', async () => {
    const { userId } = await t.register()
    const monitors = await Promise.all([1, 2, 3, 4].map((n) => create(userId, `redis-${n}`, 100)))
    const original = queue.upsertJobScheduler.bind(queue)
    let count = 0

    mock.method(queue, 'upsertJobScheduler', (async (...args: unknown[]) => {
      if (++count === 3) throw new Error('redis unavailable')

      return (original as Function)(...args)
    }) as never)
    await assert.rejects(rounds(), /redis unavailable/)
    mock.restoreAll()

    const present = (await Promise.all(monitors.map((monitor) => schedulerOf(monitor.id)))).filter(Boolean).length

    assert.equal(present, 2, 'the failing round should have applied only the monitors before the failure')
    await rounds() // a "reinício" da reconciliação
    for (const monitor of monitors) await expectConsistent(monitor.id)
  })

  it('14: Redis failing while removing an orphan or re-upserting after a revalidation: the failure surfaces and the next round converges', async () => {
    const { userId } = await t.register()
    const orphan = await create(userId, 'orphan', 60)
    const live = await create(userId, 'live', 60)

    await rounds()
    await t.prisma.endpoint.update({ where: { id: orphan.id }, data: { isActive: false } })
    await t.prisma.endpoint.update({ where: { id: live.id }, data: { interval: 90 } })

    const originalRemove = queue.removeJobScheduler.bind(queue)
    let failed = false

    mock.method(queue, 'removeJobScheduler', (async (...args: unknown[]) => {
      if (!failed) {
        failed = true
        throw new Error('redis unavailable')
      }

      return (originalRemove as Function)(...args)
    }) as never)
    await assert.rejects(rounds(), /redis unavailable/)
    mock.restoreAll()
    await rounds()
    assert.equal(await schedulersOf(orphan.id), 0)
    await expectConsistent(live.id)
  })

  it('15: the reconciler leaves schedules that are already correct untouched (no postponed executions) and preserves unrelated monitors', async () => {
    const { userId } = await t.register()
    const monitors = await Promise.all([1, 2, 3].map((n) => create(userId, `stable-${n}`, 120)))

    await rounds()

    const before = await Promise.all(monitors.map(async (monitor) => (await queue.getJobs(['delayed'])).find((job) => job.data.endpointId === monitor.id)?.id))

    await Promise.all([rounds(), rounds()])

    const after = await Promise.all(monitors.map(async (monitor) => (await queue.getJobs(['delayed'])).find((job) => job.data.endpointId === monitor.id)?.id))

    assert.deepEqual(after, before, 'a correct schedule was rewritten by the reconciler')
  })
})
