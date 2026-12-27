/**
 * Agendamento (01C.6, corrige o REL-05) com Redis e Postgres DESCARTÁVEIS: um agendamento por monitor, edição de
 * intervalo substitui o anterior, exclusão remove, reinício não duplica, repeatables LEGADOS são reconhecidos e só
 * removidos por etapa explícita, e dois processos agendando o mesmo monitor não deixam duplicatas. REAL: API
 * (Fastify/Prisma), BullMQ Queue/Worker, Redis. SIMULADO: só `outboundHttp.request` (DNS falso → servidor local).
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { after, before, describe, it, mock } from 'node:test'
import { outboundHttp } from '../src/security/outboundHttp'
import { startTestApp, type TestApp } from './helpers/integrationApp'
import { backendDir, cleanEnv } from './helpers/childProcess'
import { makeTestOutbound, startFixture, type Fixture } from './helpers/publicDestinations'
import { dockerAvailable } from './helpers/testInfra'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let t: TestApp
let queue: typeof import('../src/workers/healthCheckQueue').healthCheckQueue
let scheduler: typeof import('../src/workers/scheduler')
let processor: typeof import('../src/workers/healthCheckProcessor')
let fixture: Fixture
let url: string

const own = async () => (await queue.getJobSchedulers()).filter((entry) => entry?.key?.startsWith('health-check-'))
const pendingFor = async (endpointId: string) => (await queue.getJobs(['delayed', 'waiting', 'prioritized'])).filter((job) => job.data.endpointId === endpointId)

before(async () => {
  if (skip) return

  t = await startTestApp()
  queue = (await import('../src/workers/healthCheckQueue')).healthCheckQueue
  scheduler = await import('../src/workers/scheduler')
  await queue.obliterate({ force: true })

  const { client } = makeTestOutbound({ 'public.example.com': ['127.0.0.1'] })

  mock.method(outboundHttp, 'request', client.request)
  fixture = await startFixture((_req, res) => (res.writeHead(200), res.end('ok')))
  url = `http://public.example.com:${fixture.port}/`
  processor = await import('../src/workers/healthCheckProcessor')
  await processor.healthCheckWorker.waitUntilReady()
})

after(async () => {
  mock.restoreAll()
  await processor?.closeHealthCheckWorker()
  await fixture?.close()

  if (!skip) await t?.teardown()
})

describe('REL-05: one valid schedule per monitor', { skip }, () => {
  it('12/frequency (65 s): creating, editing the interval repeatedly and deleting/creating monitors cannot exceed the contracted cadence', async () => {
    const { tab, userId } = await t.register()
    const main = (await tab.req('POST', '/api/endpoints', { body: { name: 'main', url, interval: 60 } })).json().data

    for (const interval of [31, 32, 33, 34, 30]) {
      assert.equal((await tab.req('PUT', `/api/endpoints/${main.id}`, { body: { interval } })).statusCode, 200)
    }

    const schedules = (await own()).filter((entry) => entry.key === `health-check-${main.id}`)

    assert.equal(schedules.length, 1)
    assert.equal(schedules[0].every, 30_000)
    assert.ok((await pendingFor(main.id)).length <= 1, 'more than one pending job for the monitor')

    // 13: criar e apagar monitores em ciclos não acumula agendamentos nem jobs mortos
    for (let cycle = 0; cycle < 2; cycle++) {
      const created = await Promise.all(Array.from({ length: 12 }, (_, i) => tab.req('POST', '/api/endpoints', { body: { name: `cycle-${cycle}-${i}`, url, interval: 30 } })))
      const ids = created.filter((response) => response.statusCode === 201).map((response) => response.json().data.id as string)

      assert.equal(ids.length, 12)
      await Promise.all(ids.map((id) => tab.req('DELETE', `/api/endpoints/${id}`)))
      for (const id of ids) assert.equal((await own()).some((entry) => entry.key === `health-check-${id}`), false, 'deleted monitor kept its schedule')
    }

    await sleep(1500)
    assert.deepEqual((await own()).map((entry) => entry.key), [`health-check-${main.id}`], 'a deleted monitor schedule came back')

    // Pode sobrar, no máximo, UM job já gerado por monitor apagado (corrida entre o worker e a exclusão). Ele é inerte:
    // não faz check, se remove do agendamento e não gera próxima execução (verificado abaixo).
    const leftovers = (await queue.getJobs(['delayed', 'waiting'])).filter((job) => job.data.endpointId !== main.id)
    const perEndpoint = new Map<string, number>()

    for (const job of leftovers) perEndpoint.set(job.data.endpointId, (perEndpoint.get(job.data.endpointId) ?? 0) + 1)

    assert.ok([...perEndpoint.values()].every((count) => count <= 1), 'more than one leftover job for a deleted monitor')

    // Criar, editar e apagar não executam NENHUM check (o BullMQ, sem startDate, executaria um a cada upsert).
    const deleted = await t.prisma.endpoint.findMany({ where: { userId, isActive: false } })
    const checksOf = (ids: string[]) => t.prisma.healthCheck.count({ where: { endpointId: { in: ids } } })

    assert.equal(deleted.length, 24)
    assert.equal(fixture.hits.length, 0, 'creating/editing/deleting monitors triggered checks')
    assert.equal(await checksOf([...deleted.map((endpoint) => endpoint.id), main.id]), 0)

    // Cadência: com intervalo final de 30 s, em ~65 s o monitor roda exatamente duas vezes (+30 s e +60 s), mesmo depois
    // de 5 edições e 24 criações/exclusões; nenhum job extra de edições antigas ou de monitores apagados.
    await sleep(65_000)

    const hits = fixture.hits.length

    assert.equal(hits, 2, `${hits} checks in 65 s with a 30 s interval`)
    assert.equal(await checksOf(deleted.map((endpoint) => endpoint.id)), 0)
    assert.equal(await checksOf([main.id]), 2)
  })

  it('13: deleting through the API removes the schedule and an orphaned schedule removes itself when its job runs', async () => {
    const { tab, userId } = await t.register()
    const endpoint = (await tab.req('POST', '/api/endpoints', { body: { name: 'to-delete', url, interval: 300 } })).json().data

    assert.equal((await own()).some((entry) => entry.key === `health-check-${endpoint.id}`), true)
    await tab.req('DELETE', `/api/endpoints/${endpoint.id}`)
    assert.equal((await own()).some((entry) => entry.key === `health-check-${endpoint.id}`), false)

    // Redis indisponível na exclusão: o agendamento fica; o job seguinte o remove sozinho (autocorreção).
    const orphan = await t.prisma.endpoint.create({ data: { userId, name: 'orphan', url, expectedStatus: [200], interval: 300, timeout: 5000, isActive: false } })

    // 01C.9: addEndpointJob recusa agendar um monitor inativo (releitura após o upsert): nada fica agendado por ele.
    await scheduler.addEndpointJob(orphan)
    assert.equal((await own()).some((entry) => entry.key === `health-check-${orphan.id}`), false)

    // O órfão de verdade (exclusão que não alcançou o Redis) é criado direto na fila, sem passar por essa guarda.
    await queue.upsertJobScheduler(`health-check-${orphan.id}` as never, { every: 300_000, startDate: Date.now() + 300_000 }, { name: 'check' as never, data: { endpointId: orphan.id } })
    assert.equal((await own()).some((entry) => entry.key === `health-check-${orphan.id}`), true)

    // O job do agendamento chega ao worker (aqui entregue direto, como o BullMQ faria no horário).
    const job = { id: `repeat:health-check-${orphan.id}:1`, data: { endpointId: orphan.id }, opts: { repeat: { every: 300_000 } }, timestamp: Date.now() }

    await processor.processHealthCheckJob(job as never)

    assert.equal((await own()).some((entry) => entry.key === `health-check-${orphan.id}`), false)
  })

  it('14: restarting the scheduler (reconcile at boot) is idempotent and does not reschedule or duplicate', async () => {
    const { userId } = await t.register()
    const endpoints = await Promise.all([30, 60, 120].map((interval) => t.prisma.endpoint.create({ data: { userId, name: `boot-${interval}`, url, expectedStatus: [200], interval, timeout: 5000 } })))

    await scheduler.scheduleHealthChecks()

    const schedulesOf = async () => JSON.stringify((await own()).map((entry) => [entry.key, entry.every]).sort())
    const delayedPer = async (id: string) => (await queue.getJobs(['delayed'])).filter((job) => job.data.endpointId === id).length
    const first = await schedulesOf()

    await scheduler.scheduleHealthChecks()
    await scheduler.scheduleHealthChecks()

    assert.equal(await schedulesOf(), first)
    for (const endpoint of endpoints) assert.equal(await delayedPer(endpoint.id), 1, 'reconcile duplicated or lost the pending job')
    for (const endpoint of endpoints) assert.equal((await own()).filter((entry) => entry.key === `health-check-${endpoint.id}`).length, 1)
  })

  it('15: legacy repeatables are recognised, inert for the worker, and only removed by the explicit step (other jobs and history are kept)', async () => {
    const { userId } = await t.register()
    const active = await t.prisma.endpoint.create({ data: { userId, name: 'legacy-active', url, expectedStatus: [200], interval: 300, timeout: 5000 } })
    const gone = await t.prisma.endpoint.create({ data: { userId, name: 'legacy-gone', url, expectedStatus: [200], interval: 300, timeout: 5000, isActive: false } })

    // Formato LEGADO: queue.add com `repeat` e jobId (a chave do repeatable passa a ser um hash que inclui o intervalo).
    for (const [endpoint, every] of [[active, 45_000], [active, 90_000], [gone, 60_000]] as const) {
      await queue.add('check', { endpointId: endpoint.id }, { jobId: `health-check-${endpoint.id}`, repeat: { every } })
    }

    await queue.add('other' as never, { x: 1 } as never, { jobId: 'unrelated-job', repeat: { every: 99_000 } })
    await healthChecksHistory()

    const repeatableCountBefore = (await queue.getRepeatableJobs()).length
    const completedIdsBefore = (await queue.getCompleted()).map((job) => job.id)
    const dbRowsBefore = await t.prisma.healthCheck.count()
    const plan = await scheduler.reconcileSchedules({ dryRun: true })

    assert.equal(plan.legacyKeys.length, 3)
    assert.equal(plan.applied, false)
    assert.equal((await queue.getRepeatableJobs()).length, repeatableCountBefore, 'dry-run changed Redis')

    // Padrão (boot): aditivo, legado intocado.
    const result = await scheduler.reconcileSchedules()

    assert.ok(result.create.includes(active.id))
    assert.equal((await queue.getRepeatableJobs()).filter((job) => job.name === 'check' && !job.key.startsWith('health-check-')).length, 3, 'legacy removed without the explicit step')

    // Jobs gerados pelos legados NÃO executam check (inertes); o do agendamento atual executa.
    const delayed = await queue.getJobs(['delayed', 'waiting'])
    const legacyJobs = delayed.filter((job) => job.opts.repeat && job.data.endpointId === active.id && !String(job.id).startsWith(`repeat:health-check-${active.id}:`))
    const scheduled = delayed.filter((job) => String(job.id).startsWith(`repeat:health-check-${active.id}:`))

    assert.equal(legacyJobs.length, 2)
    assert.ok(legacyJobs.every((job) => processor.jobOrigin(job, active.id, 300) === 'legacy'))
    assert.ok(scheduled.every((job) => processor.jobOrigin(job, active.id, 300) === 'scheduled'))
    // Intervalo editado depois: job do agendamento antigo é "superseded".
    assert.equal(processor.jobOrigin({ id: `repeat:health-check-${active.id}:1`, opts: { repeat: { every: 60_000 } } } as never, active.id, 300), 'superseded')
    assert.equal(processor.jobOrigin({ id: 'manual', opts: {} } as never, active.id, 300), 'direct')

    // Etapa explícita: remove só os legados de health check.
    const applied = await scheduler.reconcileSchedules({ removeLegacy: true })

    assert.equal(applied.legacyRemoved, 3)

    const names = (await queue.getRepeatableJobs()).map((job) => `${job.name}:${job.key.startsWith('health-check-') ? 'own' : 'other'}`).sort()

    assert.deepEqual(names.filter((name) => name.startsWith('other')), ['other:other'], 'unrelated repeatable must survive')
    assert.equal((await queue.getRepeatableJobs()).filter((job) => job.name === 'check' && !job.key.startsWith('health-check-')).length, 0)
    const completedIdsAfter = new Set((await queue.getCompleted()).map((job) => job.id))

    assert.ok(completedIdsBefore.every((id) => completedIdsAfter.has(id)), 'completed job history was removed')
    assert.ok((await t.prisma.healthCheck.count()) >= dbRowsBefore, 'HealthCheck history was removed')

    // Idempotente: nova rodada não tem nada a fazer.
    const again = await scheduler.reconcileSchedules({ removeLegacy: true })

    assert.deepEqual([again.create, again.update, again.legacyRemoved], [[], [], 0])
    assert.ok(again.removeSchedulers.every((key) => !key.includes(active.id)))
    await queue.removeJobScheduler('unrelated-job')
  })

  it('16: two OS processes scheduling the same monitor at the same time leave exactly one schedule and at most one pending job', async () => {
    const { userId } = await t.register()
    const endpoint = await t.prisma.endpoint.create({ data: { userId, name: 'two-procs', url, expectedStatus: [200], interval: 300, timeout: 5000 } })
    const run = (base: number) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', path.join(backendDir, 'tests', 'helpers', 'scheduleChild.ts'), endpoint.id, String(base), '15'], {
          cwd: backendDir,
          env: cleanEnv({ NODE_ENV: 'test', DATABASE_URL: t.infra.databaseUrl, REDIS_URL: t.infra.redisUrl, AUTH_TOKEN_SECRET: t.infra.authSecret, CORS_ORIGINS: 'http://localhost:3000' }),
        })
        let out = ''

        child.stdout.on('data', (chunk) => (out += chunk))
        child.stderr.on('data', (chunk) => (out += chunk))
        child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`schedule child failed: ${out.slice(-300)}`))))
      })

    await Promise.all([run(100), run(500)])

    const mine = (await own()).filter((entry) => entry.key === `health-check-${endpoint.id}`)

    assert.equal(mine.length, 1)
    assert.ok((await pendingFor(endpoint.id)).length <= 1, `pending jobs: ${(await pendingFor(endpoint.id)).length}`)
  })

  const healthChecksHistory = async () => {
    const { userId } = await t.register()
    const endpoint = await t.prisma.endpoint.create({ data: { userId, name: 'history', url, expectedStatus: [200], interval: 300, timeout: 5000 } })

    await queue.add('check', { endpointId: endpoint.id })
    for (let i = 0; i < 50 && (await queue.getCompletedCount()) === 0; i++) await sleep(100)
    assert.ok((await queue.getCompletedCount()) > 0)
  }
})
