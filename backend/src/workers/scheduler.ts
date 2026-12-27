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

/** Tentativas de convergência do intervalo (cada uma exige que o banco tenha mudado de novo durante o upsert). */
const MAX_CONVERGENCE_ATTEMPTS = 5

/**
 * Upsert seguido de releitura (01C.9 e 01C.11). Duas corridas, uma só técnica (sem lock distribuído, porque Postgres e
 * Redis não têm transação em comum): gravar o agendamento e, DEPOIS, reler o monitor no banco.
 *
 * Seja U o upsert com o intervalo `v` e R a releitura (U antes de R).
 *  - EXCLUSÃO (01C.9): a exclusão faz (D1) `isActive = false` no banco e (D2) remove o agendamento. Se R ainda vê o monitor
 *    ativo, D1 vem depois de R, logo D2 vem depois de U e remove o agendamento. Se R o vê inativo, o agendamento é
 *    removido aqui.
 *  - INTERVALO (SKY-04 R2): a edição faz (E1) gravar o intervalo `w` e (E2) fazer o upsert com `w`. Um reconciliador (ou
 *    outra edição) com um `v` LIDO ANTES pode fazer U depois de E2 e sobrescrever `w`. Se R vê `w ≠ v`, repete o upsert com
 *    `w`; se R vê `v`, então E1 vem depois de R, logo E2 vem depois de U e `w` prevalece. O laço só termina com R igual
 *    ao valor gravado (ou monitor inativo), então o ÚLTIMO upsert é sempre coerente com a última leitura.
 * Só sobra janela se uma operação do Redis falhar: a exceção sobe (a rota responde `scheduling: pending`) e o reconciliador
 * periódico corrige em até 60 s; se um job disparar antes em monitor inativo, o worker o descarta e remove o agendamento.
 * A remoção é só do agendamento DESTE monitor; nada de outros monitores é tocado.
 */
const upsertSchedulerIfActive = async (endpoint: Pick<Endpoint, 'id' | 'interval'>) => {
  let interval = endpoint.interval

  for (let attempt = 1; attempt <= MAX_CONVERGENCE_ATTEMPTS; attempt += 1) {
    await upsertScheduler({ id: endpoint.id, interval })

    const current = await prisma.endpoint.findUnique({ where: { id: endpoint.id }, select: { isActive: true, interval: true } })

    if (!current?.isActive) {
      await healthCheckQueue.removeJobScheduler(schedulerId(endpoint.id))

      return
    }

    if (current.interval === interval) {
      return
    }

    interval = current.interval
  }

  // Edições em rajada sem parar: o agendamento fica com o último valor gravado e a reconciliação periódica fecha a diferença.
  logSafeError('SCHEDULER', new Error('interval did not converge'), { stage: 'upsert-converge', attempts: MAX_CONVERGENCE_ATTEMPTS })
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
  // Ordem importa (SKY-04 R1): os agendamentos são lidos ANTES dos monitores. Um agendamento que aparece no Redis só é
  // criado depois de o monitor existir no banco, então todo monitor com agendamento neste snapshot já está na leitura de
  // monitores a seguir e não é confundido com órfão. (A releitura na hora de remover cobre o resto.)
  // Um agendamento removido durante a leitura pode vir `undefined`: é ignorado.
  const schedulers = (await healthCheckQueue.getJobSchedulers()).filter((scheduler) => scheduler?.key && isOwnScheduler(scheduler.key))
  const endpoints = await prisma.endpoint.findMany({ where: { isActive: true }, select: { id: true, interval: true } })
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

  // Remoção com revalidação (SKY-04 R1): o plano é um snapshot e pode estar velho. Antes de remover, o monitor é relido;
  // se está ativo, o agendamento é dele e é mantido (se o intervalo divergir, é corrigido). Monitor inativo/inexistente
  // não volta a ficar ativo (não há reativação), então a decisão de remover não pode ser invalidada depois da releitura.
  for (const key of plan.removeSchedulers) {
    const endpointId = key.slice(SCHEDULER_PREFIX.length)
    const current = await prisma.endpoint.findUnique({ where: { id: endpointId }, select: { id: true, interval: true, isActive: true } })

    if (current?.isActive) {
      // Reescrever só se faltar ou divergir: um upsert à toa adiaria a próxima execução do monitor.
      const existing = await healthCheckQueue.getJobScheduler(key)

      if (!existing || Number(existing.every) !== current.interval * 1000) {
        await upsertSchedulerIfActive(current)
      }

      continue
    }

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
