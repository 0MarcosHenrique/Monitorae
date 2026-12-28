// IMPORTANTE: manter este import em primeiro lugar. Ele valida a configuração e
// encerra o processo se estiver inválida, antes de qualquer porta, worker ou scheduler.
import { config } from './config'
import { buildApp } from './app'
import { describeError } from './lib/safeLog'
import { closeHealthCheckWorker } from './workers/healthCheckProcessor'
import { scheduleHealthChecks, startScheduleReconciler } from './workers/scheduler'
import { prisma } from './lib/prisma'
import { redisConnectionOptions } from './lib/redis'
import { readAlertDeliveryConfig } from './services/alertDeliveryConfig'
import { closeStatusPublisher } from './services/healthCheckRunner'
import { createAlertDeliveryRuntime, type AlertDeliveryRuntime } from './workers/alertDeliveryRuntime'

const SHUTDOWN_HARD_LIMIT_MS = 45_000

const start = async () => {
  let stopReconciler = () => undefined as void
  let notifications: AlertDeliveryRuntime | null = null
  let shuttingDown = false
  const server = await buildApp()

  /**
   * Encerramento (idempotente): 1) novos ciclos/agendamentos param, 2) a API deixa de aceitar requisições, 3) o runtime de
   * notificações (dispatcher -> worker -> fila) termina o que está em andamento dentro do prazo, 4) o worker de health checks
   * fecha, 5) as conexões que são do servidor fecham por último. Um prazo máximo evita ficar preso para sempre.
   */
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return

    shuttingDown = true
    console.log(`\nReceived ${signal}. Shutting down gracefully...`)
    setTimeout(() => process.exit(1), SHUTDOWN_HARD_LIMIT_MS).unref()
    stopReconciler()
    await server.close().catch((error) => console.error('[SHUTDOWN] server', describeError(error)))
    await notifications?.stop().catch((error) => console.error('[SHUTDOWN] notifications', describeError(error)))
    await closeHealthCheckWorker().catch((error) => console.error('[SHUTDOWN] health-check worker', describeError(error)))
    closeStatusPublisher()
    await prisma.$disconnect().catch(() => undefined)
    process.exit(exitCode)
  }

  const listeners = ['SIGINT', 'SIGTERM']
  listeners.forEach((signal) => {
    process.on(signal, () => void shutdown(signal))
  })

  try {
    await server.listen({ port: config.port, host: '0.0.0.0' })
    console.log(`Server is running on port ${config.port}`)

    await scheduleHealthChecks()
    stopReconciler = startScheduleReconciler()

    // Só o modo `durable` liga dispatcher, fila e worker de notificações. O padrão (`inline`) não cria nada disto.
    const alertConfig = readAlertDeliveryConfig()

    if (alertConfig.mode === 'durable') {
      notifications = createAlertDeliveryRuntime({ prisma, connection: redisConnectionOptions, config: alertConfig })
      await notifications.start()
      console.log('Durable alert delivery runtime started')
    }
  } catch (err) {
    server.log.error(describeError(err), 'Failed to start server')
    await shutdown('startup failure', 1)
  }
}

start().catch((err) => {
  console.error('[STARTUP] Failed to build the application', describeError(err))
  process.exit(1)
})
