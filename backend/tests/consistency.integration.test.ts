/**
 * Consistência (01C.7): achado F (agendar depois de persistir) e achado G (status, incidente e alerta).
 * REAL: Postgres, Redis, BullMQ, Prisma, Fastify e o runner. FALHAS INJETADAS: gatilhos do próprio Postgres descartável
 * (INSERT em Alert/Incident falha) e `mock.method` em `healthCheckQueue.upsertJobScheduler`/`removeJobScheduler` e em
 * `outboundHttp.request` (check devolve 500/200 e o webhook do Discord é capturado; nada é enviado de verdade). O teste
 * "Redis indisponível" usa a ACL do Redis descartável de verdade.
 */
import assert from 'node:assert/strict'
import net from 'node:net'
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test'
import { LIMITS } from '../src/security/limits'
import { outboundHttp } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const WEBHOOK = 'https://discord.com/api/webhooks/123456789012345678/FAKEFAKEFAKEFAKEFAKEFAKEFAKE'
const ok = (status = 200) => ({ status, statusText: '', headers: {}, body: Buffer.from('ok'), truncated: false })

let t: TestApp
let queue: typeof import('../src/workers/healthCheckQueue').healthCheckQueue
let scheduler: typeof import('../src/workers/scheduler')
let runner: typeof import('../src/services/healthCheckRunner')
let monitorStatus = 200
let discordMode: 'ok' | 'status500' | 'throw' = 'ok'
let posts: string[] = []
const saved = { ...process.env }

before(async () => {
  if (skip) return

  t = await startTestApp()
  queue = (await import('../src/workers/healthCheckQueue')).healthCheckQueue
  scheduler = await import('../src/workers/scheduler')
  runner = await import('../src/services/healthCheckRunner')
})
after(async () => {
  if (!skip) await t?.teardown()
})
beforeEach(() => {
  monitorStatus = 200
  discordMode = 'ok'
  posts = []
  Object.assign(process.env, { ALERT_CHANNELS: 'DISCORD', DISCORD_WEBHOOK_URL: WEBHOOK })
  mock.method(outboundHttp, 'request', async (options: { url: string; body?: string }) => {
    if (options.url.includes('discord.com')) {
      posts.push(JSON.parse(String(options.body)).content)

      if (discordMode === 'throw') throw new Error('network down')

      return ok(discordMode === 'status500' ? 500 : 204)
    }

    return ok(monitorStatus)
  })
})
afterEach(async () => {
  mock.restoreAll()
  process.env = { ...saved }
  await failInserts([])
})

/** Gatilhos reais no Postgres descartável: o INSERT nas tabelas indicadas passa a falhar (ou volta ao normal). */
const failInserts = async (tables: ('Alert' | 'Incident')[]) => {
  await t?.prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION audit_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'simulated insert failure'; END $$ LANGUAGE plpgsql`)

  for (const table of ['Alert', 'Incident']) {
    await t.prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS audit_fail_t ON "${table}"`)

    if (tables.includes(table as 'Alert' | 'Incident')) {
      await t.prisma.$executeRawUnsafe(`CREATE TRIGGER audit_fail_t BEFORE INSERT ON "${table}" FOR EACH ROW EXECUTE FUNCTION audit_fail()`)
    }
  }
}

const monitor = async (userId: string, extra: Record<string, unknown> = {}) =>
  t.prisma.endpoint.create({ data: { userId, name: 'consistency', url: 'https://api.example.com/health', expectedStatus: [200], interval: 60, timeout: 5000, currentStatus: 'UP', ...extra } })
const state = async (id: string) => ({
  status: (await t.prisma.endpoint.findUniqueOrThrow({ where: { id } })).currentStatus,
  checks: await t.prisma.healthCheck.count({ where: { endpointId: id } }),
  incidents: await t.prisma.incident.count({ where: { endpointId: id } }),
  open: await t.prisma.incident.count({ where: { endpointId: id, resolvedAt: null } }),
  alerts: await t.prisma.alert.findMany({ where: { endpointId: id }, orderBy: { createdAt: 'asc' } }),
})
const run = async (id: string, signal?: AbortSignal) => runner.processEndpointHealthCheck(await t.prisma.endpoint.findUniqueOrThrow({ where: { id } }), signal)

describe('G: status, incident and alert intent are consistent', { skip }, () => {
  for (const table of ['Alert', 'Incident'] as const) {
    it(`${table === 'Alert' ? 7 : 8}: failing to persist ${table}: the transition is NOT lost, the HealthCheck is kept, and the retry produces exactly one incident and one alert`, async () => {
      const { userId } = await t.register()
      const endpoint = await monitor(userId)

      monitorStatus = 500
      await failInserts([table])
      await assert.rejects(run(endpoint.id))

      const failed = await state(endpoint.id)

      assert.equal(failed.status, 'UP', 'status moved to DOWN although incident/alert were not persisted (transition lost)')
      assert.equal(failed.checks, 1, 'the valid HealthCheck was rolled back')
      assert.deepEqual([failed.incidents, failed.alerts.length, posts.length], [0, 0, 0])

      await failInserts([])
      await run(endpoint.id) // retry (job retry / next check)

      const after = await state(endpoint.id)

      assert.deepEqual([after.status, after.incidents, after.open, after.alerts.length, posts.length], ['DOWN', 1, 1, 1, 1])
      assert.equal(after.alerts[0].sent, true)
      assert.equal(after.checks, 2)
    })
  }

  it('9: a failure right after the HealthCheck was persisted leaves state recoverable (no half-applied transition)', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    monitorStatus = 500
    await failInserts(['Incident', 'Alert'])
    await assert.rejects(run(endpoint.id))
    assert.deepEqual(await state(endpoint.id).then((s) => [s.status, s.checks, s.incidents, s.alerts.length]), ['UP', 1, 0, 0])
  })

  for (const mode of ['status500', 'throw'] as const) {
    it(`10: Discord delivery failure (${mode}) keeps the HealthCheck, incident and a pending alert; no duplicate on the next check`, async () => {
      const { userId } = await t.register()
      const endpoint = await monitor(userId)

      monitorStatus = 500
      discordMode = mode
      assert.ok(await run(endpoint.id), 'delivery failure must not fail the check')

      const first = await state(endpoint.id)

      assert.deepEqual([first.status, first.checks, first.incidents, first.alerts.length, first.alerts[0].sent, first.alerts[0].sentAt], ['DOWN', 1, 1, 1, false, null])

      await run(endpoint.id)
      await run(endpoint.id)

      const later = await state(endpoint.id)

      assert.deepEqual([later.checks, later.incidents, later.alerts.length], [3, 1, 1], 'retries duplicated incidents or alerts')
    })
  }

  it('11: SMTP unavailable (real connection refused): same guarantees', async () => {
    const closed = await new Promise<number>((resolve) => {
      const server = net.createServer().listen(0, '127.0.0.1', () => {
        const port = (server.address() as net.AddressInfo).port

        server.close(() => resolve(port))
      })
    })

    Object.assign(process.env, { ALERT_CHANNELS: 'EMAIL', SMTP_HOST: '127.0.0.1', SMTP_PORT: String(closed), SMTP_USER: 'u', SMTP_PASS: 'p', ALERT_EMAIL_FROM: 'a@example.test', ALERT_EMAIL_TO: 'b@example.test' })

    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    monitorStatus = 500
    assert.ok(await run(endpoint.id))

    const result = await state(endpoint.id)

    assert.deepEqual([result.status, result.incidents, result.alerts.length, result.alerts[0].channel, result.alerts[0].sent], ['DOWN', 1, 1, 'EMAIL', false])
  })

  it('12a: aborted BEFORE persisting (lease lost): nothing is recorded as DOWN and the transition is still detectable', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const controller = new AbortController()

    mock.method(outboundHttp, 'request', async () => (controller.abort(), ok(500)))
    await assert.rejects(run(endpoint.id, controller.signal), runner.CheckDiscardedError)
    assert.deepEqual(await state(endpoint.id).then((s) => [s.status, s.checks, s.incidents, s.alerts.length]), ['UP', 0, 0, 0])
  })

  it('12b: aborted between channels (after the commit): status, incident and every alert intent are persisted; the undelivered channel stays pending', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)
    const controller = new AbortController()
    const telegram: string[] = []

    monitorStatus = 500
    void monitorStatus

    Object.assign(process.env, { ALERT_CHANNELS: 'DISCORD,TELEGRAM', TELEGRAM_BOT_TOKEN: '123456789:FAKEFAKEFAKEFAKEFAKEFAKE', TELEGRAM_CHAT_ID: '-100123' })
    mock.restoreAll()
    mock.method(outboundHttp, 'request', async (options: { url: string }) => {
      if (options.url.includes('discord.com')) return controller.abort(), ok(204) // a entrega do 1º canal vai bem e o lease se perde
      if (options.url.includes('telegram.org')) return telegram.push('sent'), ok(200)

      return ok(500)
    })
    await run(endpoint.id, controller.signal)

    const result = await state(endpoint.id)

    assert.deepEqual([result.status, result.incidents, result.alerts.map((a) => [a.channel, a.sent])], ['DOWN', 1, [['DISCORD', true], ['TELEGRAM', false]]])
    assert.equal(telegram.length, 0, 'delivery continued after the abort')
  })

  it('13/15: concurrent checks of the same monitor create ONE incident and ONE alert (DOWN) and later ONE UP_AGAIN', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    monitorStatus = 500
    await Promise.all(Array.from({ length: 8 }, () => run(endpoint.id)))

    const down = await state(endpoint.id)

    assert.deepEqual([down.status, down.checks, down.incidents, down.open, down.alerts.length, posts.length], ['DOWN', 8, 1, 1, 1, 1])

    monitorStatus = 200
    await Promise.all(Array.from({ length: 8 }, () => run(endpoint.id)))

    const up = await state(endpoint.id)

    assert.deepEqual([up.status, up.incidents, up.open, up.alerts.map((a) => a.type), posts.length], ['UP', 1, 0, ['DOWN', 'UP_AGAIN'], 2])
  })

  it('14: UP → DOWN → UP → DOWN records one incident per outage with the right duration, and only transitions alert', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    for (const status of [500, 500, 200, 200, 500]) {
      monitorStatus = status
      await run(endpoint.id)
      await sleep(30)
    }

    const result = await state(endpoint.id)
    const incidents = await t.prisma.incident.findMany({ where: { endpointId: endpoint.id }, orderBy: { startedAt: 'asc' } })

    assert.deepEqual(result.alerts.map((a) => a.type), ['DOWN', 'UP_AGAIN', 'DOWN'])
    assert.equal(incidents.length, 2)
    assert.ok(incidents[0].resolvedAt && incidents[0].duration !== null)
    assert.equal(incidents[1].resolvedAt, null)
    assert.equal(result.status, 'DOWN')
  })

  it('UP_AGAIN resolves every open incident (including duplicates left by the old behaviour)', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId, { currentStatus: 'DOWN' })

    await t.prisma.incident.createMany({ data: [{ endpointId: endpoint.id }, { endpointId: endpoint.id }] })
    await run(endpoint.id)
    assert.equal((await state(endpoint.id)).open, 0)
  })

  it('16: users stay isolated: each user only sees the incidents and alerts of their own monitors', async () => {
    const a = await t.register()
    const b = await t.register()
    const ea = await monitor(a.userId, { name: 'a-private' })
    const eb = await monitor(b.userId, { name: 'b-private' })

    monitorStatus = 500
    await run(ea.id)
    await run(eb.id)

    const seenByA = (await a.tab.req('GET', `/api/endpoints/${ea.id}`)).json().data
    const crossRead = await a.tab.req('GET', `/api/endpoints/${eb.id}`)

    assert.equal(seenByA.alerts.length, 1)
    assert.equal(seenByA.incidents.length, 1)
    assert.ok(!JSON.stringify(seenByA).includes('b-private'))
    assert.equal(crossRead.statusCode, 404)
    assert.ok(posts.every((message) => message.includes('a-private') || message.includes('b-private')))
  })

  it('an inactive monitor is not transitioned and nothing is recorded as an alert', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId)

    monitorStatus = 500
    await t.prisma.endpoint.update({ where: { id: endpoint.id }, data: { isActive: false } })
    assert.equal(await run(endpoint.id), null)
    assert.deepEqual(await state(endpoint.id).then((s) => [s.checks, s.incidents, s.alerts.length]), [0, 0, 0])
  })
})

describe('F: scheduling after persisting', { skip }, () => {
  const failScheduling = () => {
    mock.method(queue, 'upsertJobScheduler', async () => {
      throw new Error('redis down')
    })
    mock.method(queue, 'removeJobScheduler', async () => {
      throw new Error('redis down')
    })
  }
  const schedulerFor = async (id: string) => (await queue.getJobScheduler(`health-check-${id}`)) ?? null

  it('1/3: POST when scheduling fails AFTER the commit answers 201 (it was saved), flags the pending schedule, and a reconciliation fixes it without duplicates', async () => {
    const { tab, userId } = await t.register()

    failScheduling()

    const response = await tab.req('POST', '/api/endpoints', { body: { name: 'f-post', url: 'https://api.example.com/health', interval: 120 } })

    assert.equal(response.statusCode, 201)
    assert.equal(response.json().meta?.scheduling, 'pending')
    assert.equal(response.json().data.name, 'f-post')

    const id = response.json().data.id

    assert.equal(await t.prisma.endpoint.count({ where: { userId } }), 1)
    assert.equal(await schedulerFor(id), null)

    mock.restoreAll()

    // Redis voltou: uma reconciliação (periódica ou no boot) cria o agendamento; repetir não duplica.
    await scheduler.reconcileSchedules()
    await scheduler.reconcileSchedules()
    assert.equal((await schedulerFor(id))?.every, 120_000)
    assert.equal(await t.prisma.endpoint.count({ where: { userId } }), 1)
    assert.equal((await queue.getJobSchedulers()).filter((entry) => entry?.key === `health-check-${id}`).length, 1)
  })

  it('2: PUT when rescheduling fails answers 200 with the saved change, and reconciliation applies the new interval', async () => {
    const { tab } = await t.register()
    const id = (await tab.req('POST', '/api/endpoints', { body: { name: 'f-put', url: 'https://api.example.com/health', interval: 120 } })).json().data.id

    failScheduling()

    const response = await tab.req('PUT', `/api/endpoints/${id}`, { body: { interval: 300 } })

    assert.equal(response.statusCode, 200)
    assert.equal(response.json().meta?.scheduling, 'pending')
    assert.equal(response.json().data.interval, 300)
    mock.restoreAll()
    assert.equal((await schedulerFor(id))?.every, 120_000, 'the old interval is still scheduled until reconciled')
    await scheduler.reconcileSchedules()
    assert.equal((await schedulerFor(id))?.every, 300_000)
  })

  it('DELETE when removing the schedule fails answers 200 and reconciliation removes the leftover schedule', async () => {
    const { tab } = await t.register()
    const id = (await tab.req('POST', '/api/endpoints', { body: { name: 'f-del', url: 'https://api.example.com/health', interval: 120 } })).json().data.id

    failScheduling()

    const response = await tab.req('DELETE', `/api/endpoints/${id}`)

    assert.equal(response.statusCode, 200)
    mock.restoreAll()
    assert.ok(await schedulerFor(id))
    await scheduler.reconcileSchedules()
    assert.equal(await schedulerFor(id), null)
  })

  it('the per-user quota is unaffected: monitors saved with failed scheduling still count (25 max)', async () => {
    const { tab } = await t.register()

    failScheduling()

    const codes: number[] = []

    for (let i = 0; i < LIMITS.maxActiveMonitorsPerUser + 1; i++) {
      codes.push((await tab.req('POST', '/api/endpoints', { body: { name: `q-${i}`, url: 'https://api.example.com/health', interval: 120 } })).statusCode)
    }

    assert.deepEqual([codes.filter((code) => code === 201).length, codes[codes.length - 1]], [LIMITS.maxActiveMonitorsPerUser, 403])
  })

  it('4: restart (boot reconciliation) schedules every active monitor that lacks a schedule', async () => {
    const { userId } = await t.register()
    const endpoints = await Promise.all([60, 90].map((interval) => monitor(userId, { interval })))

    await scheduler.scheduleHealthChecks()
    for (const endpoint of endpoints) assert.equal((await schedulerFor(endpoint.id))?.every, endpoint.interval * 1000)
  })

  it('5: a monitor deleted while a reconciliation is running does not get a schedule', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId, { interval: 77 })
    const original = queue.getRepeatableJobs.bind(queue)

    // A exclusão acontece exatamente entre o plano e a aplicação. Desde a 01C.11 o plano lê agendamentos e monitores e só
    // então os repeatables legados (`getRepeatableJobs`, último passo do plano): é nesse ponto que a barreira fica.
    mock.method(queue, 'getRepeatableJobs', async (...args: Parameters<typeof original>) => {
      const result = await original(...args)

      await t.prisma.endpoint.update({ where: { id: endpoint.id }, data: { isActive: false } })

      return result
    })

    const result = await scheduler.reconcileSchedules()

    mock.restoreAll()
    assert.ok(result.create.includes(endpoint.id))
    assert.equal(await schedulerFor(endpoint.id), null)
  })

  /**
   * 01C.9 — corrida confirmada na 01C.8: a exclusão (rota DELETE real) cai DEPOIS de a reconciliação ter lido o monitor
   * como ativo e ANTES do upsert dele. O portão pausa o upsert só do monitor-alvo; os demais seguem normalmente.
   */
  const pauseUpsertOf = (endpointId: string) => {
    const original = queue.upsertJobScheduler.bind(queue)
    let reached!: () => void
    let release!: () => void
    const atTarget = new Promise<void>((resolve) => (reached = resolve))
    const gate = new Promise<void>((resolve) => (release = resolve))

    mock.method(queue, 'upsertJobScheduler', async (...args: Parameters<typeof original>) => {
      if (String(args[0]).includes(endpointId)) {
        reached()
        await gate
      }

      return original(...args)
    })

    return { atTarget, release }
  }
  const pendingJobsOf = async (endpointId: string) => (await queue.getDelayed()).filter((job) => job.data.endpointId === endpointId).length

  it('5b (01C.9): a monitor deleted through the API between the reconciliation read and its upsert does not keep a schedule or a pending job; other monitors are untouched', async () => {
    const { tab, userId } = await t.register()
    const victim = await monitor(userId, { interval: 91 })
    const bystander = await monitor(userId, { interval: 92 })
    const newcomer = await monitor(userId, { interval: 93 })

    await scheduler.addEndpointJob(bystander)

    const bystanderBefore = await schedulerFor(bystander.id)
    const gate = pauseUpsertOf(victim.id)
    const reconciling = scheduler.reconcileSchedules({ includeLegacy: false })

    await gate.atTarget

    const response = await tab.req('DELETE', `/api/endpoints/${victim.id}`)

    assert.equal(response.statusCode, 200)
    assert.equal(await schedulerFor(victim.id), null, 'the DELETE removed the schedule before the pending upsert')
    gate.release()
    await reconciling
    mock.restoreAll()

    assert.equal(await schedulerFor(victim.id), null, 'the late upsert must not leave a schedule behind')
    assert.equal(await pendingJobsOf(victim.id), 0, 'nor the next job it generated')
    assert.equal((await t.prisma.endpoint.findUniqueOrThrow({ where: { id: victim.id } })).isActive, false)
    assert.equal(await t.prisma.healthCheck.count({ where: { endpointId: victim.id } }), 0)
    assert.deepEqual([(await schedulerFor(bystander.id))?.every, await pendingJobsOf(bystander.id)], [bystanderBefore?.every, 1], 'another monitor schedule and job are untouched')
    assert.ok(await schedulerFor(newcomer.id), 'active monitors reconciled in the same round are still scheduled')
    assert.equal((await queue.getJobSchedulers()).filter((entry) => entry?.key === `health-check-${victim.id}`).length, 0)
  })

  it('5c (01C.9): the same race in addEndpointJob (PUT/POST racing a DELETE) leaves no schedule for the deleted monitor', async () => {
    const { tab, userId } = await t.register()
    const victim = await monitor(userId, { interval: 94 })
    const gate = pauseUpsertOf(victim.id)
    const adding = scheduler.addEndpointJob(victim)

    await gate.atTarget
    assert.equal((await tab.req('DELETE', `/api/endpoints/${victim.id}`)).statusCode, 200)
    gate.release()
    await adding
    mock.restoreAll()

    assert.equal(await schedulerFor(victim.id), null)
    assert.equal(await pendingJobsOf(victim.id), 0)
  })

  it('5d (01C.9): a delete completing right after the upsert (the other ordering: the DELETE removal wins) leaves no schedule either', async () => {
    const { tab, userId } = await t.register()
    const victim = await monitor(userId, { interval: 95 })
    const original = queue.upsertJobScheduler.bind(queue)

    // A exclusão completa logo DEPOIS do upsert: a própria remoção do DELETE vem por último (a compensação cobre o 5b/5c).
    mock.method(queue, 'upsertJobScheduler', async (...args: Parameters<typeof original>) => {
      const result = await original(...args)

      if (String(args[0]).includes(victim.id)) await tab.req('DELETE', `/api/endpoints/${victim.id}`)

      return result
    })
    await scheduler.reconcileSchedules({ includeLegacy: false })
    mock.restoreAll()

    assert.equal(await schedulerFor(victim.id), null)
    assert.equal(await pendingJobsOf(victim.id), 0)
  })

  it('6: a job from a replaced schedule that reaches a worker while the interval is being changed is ignored', async () => {
    const { tab } = await t.register()
    const id = (await tab.req('POST', '/api/endpoints', { body: { name: 'f-race', url: 'https://api.example.com/health', interval: 120 } })).json().data.id
    const processor = await import('../src/workers/healthCheckProcessor')

    await tab.req('PUT', `/api/endpoints/${id}`, { body: { interval: 300 } })
    // Job gerado pelo agendamento ANTIGO (every 120 s) chega depois da edição.
    await processor.processHealthCheckJob({ id: `repeat:health-check-${id}:1`, data: { endpointId: id }, opts: { repeat: { every: 120_000 } }, timestamp: Date.now() } as never)
    assert.equal(await t.prisma.healthCheck.count({ where: { endpointId: id } }), 0)
    await processor.closeHealthCheckWorker()
  })

  it('real Redis outage: addEndpointJob fails (ACL denies scripts), the monitor is untouched, and reconciliation recovers after Redis is back', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId, { interval: 45 })

    await t.denyRedis('evalsha', 'eval')
    await assert.rejects(scheduler.addEndpointJob(endpoint))
    await t.allowRedis('evalsha', 'eval')
    assert.equal(await schedulerFor(endpoint.id), null)
    await scheduler.reconcileSchedules()
    assert.equal((await schedulerFor(endpoint.id))?.every, 45_000)
  })

  it('periodic reconciler: survives a failing round (Redis down) and heals on the next one', async () => {
    const { userId } = await t.register()
    const endpoint = await monitor(userId, { interval: 55 })
    let calls = 0
    const original = queue.getJobSchedulers.bind(queue)

    mock.method(queue, 'getJobSchedulers', async (...args: Parameters<typeof original>) => {
      if (++calls === 1) throw new Error('redis down')

      return original(...args)
    })

    const stop = scheduler.startScheduleReconciler(150)

    for (let i = 0; i < 60 && !(await schedulerFor(endpoint.id)); i++) await sleep(100)

    stop()
    mock.restoreAll()
    assert.ok(calls >= 2)
    assert.equal((await schedulerFor(endpoint.id))?.every, 55_000)
  })
})
