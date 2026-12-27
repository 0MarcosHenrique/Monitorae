import { Endpoint } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { logSafeError } from '../lib/safeLog'
import { LIMITS } from '../security/limits'
import { HealthCheckJob, healthCheckQueue } from './healthCheckQueue'

/**
 * Agendamento dos checks (01C.6, corrige o REL-05).
 *
 * Cada monitor tem UM Job Scheduler do BullMQ com id determinístico (`health-check-<endpointId>`). `upsertJobScheduler`
 * é atômico no Redis e idempotente: criar, editar o intervalo ou reiniciar o servidor nunca deixa dois agendamentos do
 * mesmo monitor (a chave do repeatable legado incluía o intervalo, então cada edição criava outro). Excluir remove o
 * agendamento.
 *
 * Tipos de job na fila `health-checks` (ver docs/ssrf-destination-policy.md, seção 12):
 *  - agendamento (scheduler): a "receita" que gera um job por intervalo; vive em `bull:health-checks:repeat`;
 *  - job atrasado (delayed): a próxima execução já criada pelo agendamento, esperando seu horário;
 *  - job ativo/em espera: execução em curso ou pronta para um worker;
 *  - histórico: jobs concluídos/falhos, retidos por tempo/quantidade (removeOnComplete/removeOnFail).
 * Repeatables LEGADOS (criados antes desta correção, chave = hash) são identificados por `name === 'check'` e chave que
 * não começa com `health-check-`. O worker ignora os jobs gerados por eles; a remoção é uma etapa explícita.
 */
export const SCHEDULER_PREFIX = 'health-check-'
export const schedulerId = (endpointId: string) => `${SCHEDULER_PREFIX}${endpointId}`
/** O BullMQ tipa o id do agendamento com o tipo do nome do job; em runtime é só uma string. */
const asBullId = (id: string) => id as unknown as 'check'

const isOwnScheduler = (key: string) => key.startsWith(SCHEDULER_PREFIX)

export type ReconcilePlan = {
  create: string[]
  update: string[]
  removeSchedulers: string[]
  /** Chaves de repeatables legados de health check (ainda não removidos). */
  legacyKeys: string[]
}

export type ReconcileResult = ReconcilePlan & { applied: boolean; legacyRemoved: number }

/**
 * Cria ou substitui o agendamento do monitor. `startDate` = agora + intervalo: SEM isso o BullMQ executa um job
 * imediatamente a cada upsert, e criar/editar/apagar monitores em sequência viraria uma forma de gerar checks acima da
 * frequência contratada. Assim, editar o intervalo só ADIA a próxima execução e nunca antecipa nenhuma.
 */
const upsertScheduler = async (endpoint: Pick<Endpoint, 'id' | 'interval'>) => {
  const every = endpoint.interval * 1000
  const data: HealthCheckJob = { endpointId: endpoint.id }

  await healthCheckQueue.upsertJobScheduler(asBullId(schedulerId(endpoint.id)), { every, startDate: Date.now() + every }, { name: 'check' as const, data })
}

/**
 * Upsert seguido de releitura (01C.9). O monitor pode ser excluído (soft delete: `isActive = false`) ENTRE a leitura que
 * decidiu agendar e o upsert; sem isto o upsert recriaria o agendamento de um monitor já excluído.
 *
 * Por que a releitura fecha a corrida (sem lock distribuído): a exclusão faz (D1) gravar `isActive = false` e (D2) remover o
 * agendamento. Seja (U) o upsert e (R) a releitura, com U antes de R.
 *  - Se R ainda vê o monitor ativo, D1 acontece depois de R, logo D2 acontece depois de U e remove o agendamento.
 *  - Se R vê o monitor inativo, a remoção compensatória abaixo o apaga.
 * Só sobra janela se D2 falhar (Redis fora do ar): então o reconciliador periódico remove o agendamento órfão (<= 60 s) e,
 * se o job disparar antes, o worker o descarta e remove o agendamento. Nenhum check é executado em monitor inativo.
 * A remoção é só do agendamento DESTE monitor (e do próximo job que ele gerou); nada de outros monitores é tocado.
 */
const upsertSchedulerIfActive = async (endpoint: Pick<Endpoint, 'id' | 'interval'>) => {
  await upsertScheduler(endpoint)

  const current = await prisma.endpoint.findUnique({ where: { id: endpoint.id }, select: { isActive: true } })

  if (!current?.isActive) {
    await healthCheckQueue.removeJobScheduler(schedulerId(endpoint.id))
  }
}

export const addEndpointJob = async (endpoint: Pick<Endpoint, 'id' | 'interval'>) => {
  const existing = await healthCheckQueue.getJobScheduler(schedulerId(endpoint.id))

  // Sem mudança de intervalo: não reescreve (editar nome/URL não adia nem mexe no agendamento).
  if (existing && existing.every === endpoint.interval * 1000) {
    return
  }

  await upsertSchedulerIfActive(endpoint)
}

export const removeEndpointJob = async (endpointId: string) => {
  await healthCheckQueue.removeJobScheduler(schedulerId(endpointId))
}

const listLegacyKeys = async () => {
  const repeatables = await healthCheckQueue.getRepeatableJobs()

  return repeatables.filter((job) => job.name === 'check' && !isOwnScheduler(job.key)).map((job) => job.key)
}

/** Calcula (sem alterar nada) o que falta para o Redis refletir os monitores ativos. */
export const planSchedules = async ({ includeLegacy = true } = {}): Promise<ReconcilePlan> => {
  const endpoints = await prisma.endpoint.findMany({ where: { isActive: true }, select: { id: true, interval: true } })
  // Um agendamento removido durante a leitura pode vir `undefined`: é ignorado.
  const schedulers = (await healthCheckQueue.getJobSchedulers()).filter((scheduler) => scheduler?.key && isOwnScheduler(scheduler.key))
  const byId = new Map(schedulers.map((scheduler) => [scheduler.key, Number(scheduler.every)]))
  const activeIds = new Set(endpoints.map((endpoint) => schedulerId(endpoint.id)))
  const plan: ReconcilePlan = { create: [], update: [], removeSchedulers: [], legacyKeys: includeLegacy ? await listLegacyKeys() : [] }

  for (const endpoint of endpoints) {
    const every = byId.get(schedulerId(endpoint.id))

    if (every === undefined) plan.create.push(endpoint.id)
    else if (every !== endpoint.interval * 1000) plan.update.push(endpoint.id)
  }

  for (const key of byId.keys()) {
    if (!activeIds.has(key)) plan.removeSchedulers.push(key)
  }

  return plan
}

/**
 * Reconciliação idempotente. Por padrão é ADITIVA e só mexe nos agendamentos próprios (cria os que faltam, corrige
 * intervalos, remove os de monitores inativos/inexistentes). Repeatables legados só são removidos com
 * `removeLegacy: true` (script `scripts/reconcile-schedules.ts --apply --remove-legacy`); outros tipos de job nunca.
 * Pode rodar em vários processos ao mesmo tempo: cada passo é um upsert/remove atômico por id.
 */
export const reconcileSchedules = async ({ dryRun = false, removeLegacy = false, includeLegacy = true } = {}): Promise<ReconcileResult> => {
  const plan = await planSchedules({ includeLegacy: includeLegacy || removeLegacy })

  if (dryRun) {
    return { ...plan, applied: false, legacyRemoved: 0 }
  }

  const endpoints = await prisma.endpoint.findMany({ where: { id: { in: [...plan.create, ...plan.update] }, isActive: true }, select: { id: true, interval: true } })

  for (const endpoint of endpoints) {
    await upsertSchedulerIfActive(endpoint)
  }

  for (const key of plan.removeSchedulers) {
    await healthCheckQueue.removeJobScheduler(key)
  }

  let legacyRemoved = 0

  if (removeLegacy) {
    for (const key of plan.legacyKeys) {
      if (await healthCheckQueue.removeRepeatableByKey(key)) legacyRemoved += 1
    }
  }

  return { ...plan, applied: true, legacyRemoved }
}

export const scheduleHealthChecks = async () => {
  try {
    const result = await reconcileSchedules()

    console.log(`[SCHEDULER] Reconciled: ${result.create.length} created, ${result.update.length} updated, ${result.removeSchedulers.length} removed, ${result.legacyKeys.length} legacy repeatables left (inert)`)
  } catch (error) {
    logSafeError('SCHEDULER', error)
    throw error
  }
}

/**
 * Reconciliação periódica (01C.7): se o agendamento falhou depois de o monitor ser salvo (Redis fora do ar), ou uma
 * exclusão não removeu o agendamento, a próxima rodada corrige sem depender de reiniciar o servidor. Cada rodada é
 * idempotente e segura em vários processos; uma rodada que falha é registrada e a seguinte tenta de novo.
 */
export const startScheduleReconciler = (intervalMs: number = LIMITS.scheduleReconcileMs) => {
  let running = false
  const timer = setInterval(async () => {
    if (running) return

    running = true

    try {
      await reconcileSchedules({ includeLegacy: false })
    } catch (error) {
      logSafeError('SCHEDULER', error, { stage: 'periodic-reconcile' })
    } finally {
      running = false
    }
  }, intervalMs)

  timer.unref()

  return () => clearInterval(timer)
}
