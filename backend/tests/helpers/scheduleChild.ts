/** Processo filho dos testes de agendamento: age como "outro processo" tentando agendar o mesmo monitor. */
import { healthCheckQueue } from '../../src/workers/healthCheckQueue'
import { addEndpointJob } from '../../src/workers/scheduler'

const [endpointId, base, count] = process.argv.slice(2)

;(async () => {
  for (let i = 0; i < Number(count); i++) {
    await addEndpointJob({ id: endpointId, interval: Number(base) + i })
  }

  await healthCheckQueue.close()
  console.log('SCHEDULE_DONE')
  process.exit(0)
})()
