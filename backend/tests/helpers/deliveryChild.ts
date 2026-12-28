/**
 * Processo filho dos testes de 12B-4: um "dispatcher" (fase de claim) ou um "worker" (processa um job) REAL, em processo Node
 * separado, contra o PostgreSQL descartável. `START_AT` (epoch ms) é a barreira: todos os filhos começam juntos. Não é código de produção.
 */
import { prisma } from '../../src/lib/prisma'
import { createDeliveryProcessor } from '../../src/workers/alertDeliveryWorker'
import * as store from '../../src/services/alertDeliveryStore'
import { ACCEPTED } from '../../src/services/alertDeliveryOutcome'

const startAt = Number(process.env.START_AT)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const main = async () => {
  await prisma.$queryRaw`SELECT 1`
  console.log('CHILD_READY', process.pid)
  await sleep(Math.max(0, startAt - Date.now()))

  if (process.env.CHILD_MODE === 'claim') {
    const options = JSON.parse(process.env.CHILD_OPTS ?? '{}')
    const claimed: string[] = []

    for (let round = 0; round < (options.rounds ?? 1); round++) {
      const result = await store.claimWithQuotas(prisma, { limit: options.limit, claimedBy: `child-${process.pid}`, leaseMs: 120_000, maxInFlight: options.maxInFlight, maxPerUser: options.maxPerUser, maxPerChannel: options.maxPerChannel })

      claimed.push(...result.claimed.map((row) => row.id))
    }

    console.log('RESULT', JSON.stringify({ pid: process.pid, claimed }))
  } else {
    const payload = JSON.parse(process.env.CHILD_PAYLOAD ?? '{}')
    let calls = 0
    const processor = createDeliveryProcessor({
      prisma,
      store,
      isConfigured: () => true,
      retryDelayMs: 0,
      minLeaseToStartMs: 1_000,
      attempt: async () => {
        calls += 1
        await sleep(Number(process.env.ATTEMPT_MS ?? 300))

        return ACCEPTED(204)
      },
    })
    const result = await processor(payload)

    console.log('RESULT', JSON.stringify({ pid: process.pid, result, calls }))
  }

  await prisma.$disconnect()
  process.exit(0)
}

main().catch(() => process.exit(1))
