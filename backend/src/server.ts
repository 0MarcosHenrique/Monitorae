// IMPORTANTE: manter este import em primeiro lugar. Ele valida a configuração e
// encerra o processo se estiver inválida, antes de qualquer porta, worker ou scheduler.
import { config } from './config'
import { buildApp } from './app'
import { describeError } from './lib/safeLog'
import './workers/healthCheckProcessor'
import { scheduleHealthChecks, startScheduleReconciler } from './workers/scheduler'

const start = async () => {
  let stopReconciler = () => undefined as void
  const server = await buildApp()

  const listeners = ['SIGINT', 'SIGTERM']
  listeners.forEach((signal) => {
    process.on(signal, async () => {
      console.log(`\nReceived ${signal}. Shutting down gracefully...`)
      stopReconciler()
      await server.close()
      process.exit(0)
    })
  })

  try {
    await server.listen({ port: config.port, host: '0.0.0.0' })
    console.log(`Server is running on port ${config.port}`)

    await scheduleHealthChecks()
    stopReconciler = startScheduleReconciler()
  } catch (err) {
    server.log.error(describeError(err), 'Failed to start server')
    process.exit(1)
  }
}

start().catch((err) => {
  console.error('[STARTUP] Failed to build the application', describeError(err))
  process.exit(1)
})
