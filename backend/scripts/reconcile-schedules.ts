/**
 * Reconciliação dos agendamentos (01C.6). SEGURO POR PADRÃO: sem flags só imprime o plano (dry-run), sem escrever.
 *
 *   npx tsx scripts/reconcile-schedules.ts                          # plano (somente leitura)
 *   npx tsx scripts/reconcile-schedules.ts --apply                  # cria/corrige agendamentos próprios
 *   npx tsx scripts/reconcile-schedules.ts --apply --remove-legacy  # também remove repeatables LEGADOS de health check
 *
 * Só toca a fila `health-checks`; nunca apaga jobs concluídos/falhos nem repeatables de outros nomes. Imprime apenas
 * contagens e ids de monitor (nunca URLs, headers ou bodies). Usa DATABASE_URL e REDIS_URL do ambiente.
 */
import { prisma } from '../src/lib/prisma'
import { healthCheckQueue } from '../src/workers/healthCheckQueue'
import { reconcileSchedules } from '../src/workers/scheduler'

const apply = process.argv.includes('--apply')
const removeLegacy = process.argv.includes('--remove-legacy')

reconcileSchedules({ dryRun: !apply, removeLegacy })
  .then((result) => {
    console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', removeLegacy, create: result.create, update: result.update, removeSchedulers: result.removeSchedulers.length, legacyRepeatables: result.legacyKeys.length, legacyRemoved: result.legacyRemoved }, null, 2))
  })
  .finally(async () => {
    await healthCheckQueue.close()
    await prisma.$disconnect()
    process.exit(0)
  })
