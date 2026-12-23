// IMPORTANTE: manter este import em primeiro lugar. Ele valida a configuração e
// encerra o processo se estiver inválida, antes de qualquer porta, worker ou scheduler.
import { config } from './config'
import Fastify from 'fastify'
import { registerCors } from './plugins/cors'
import { authRoutes } from './routes/auth'
import { endpointRoutes } from './routes/endpoints'
import { describeError } from './lib/safeLog'
import './workers/healthCheckProcessor'
import { scheduleHealthChecks } from './workers/scheduler'

const server = Fastify({
  logger: {
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
      censor: '[REDACTED]',
    },
  },
})

registerCors(server, config.corsOrigins)

server.get('/health', async () => {
  return {
    status: 'ok',
    service: 'monitorae-backend',
    timestamp: new Date().toISOString(),
  }
})

server.register(authRoutes, { prefix: '/api/auth' })
server.register(endpointRoutes, { prefix: '/api/endpoints' })

const start = async () => {
  try {
    await server.listen({ port: config.port, host: '0.0.0.0' })
    console.log(`Server is running on port ${config.port}`)

    await scheduleHealthChecks()
  } catch (err) {
    server.log.error(describeError(err), 'Failed to start server')
    process.exit(1)
  }
}

const listeners = ['SIGINT', 'SIGTERM']
listeners.forEach((signal) => {
  process.on(signal, async () => {
    console.log(`\nReceived ${signal}. Shutting down gracefully...`)
    await server.close()
    process.exit(0)
  })
})

start()
