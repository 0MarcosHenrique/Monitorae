import cors, { FastifyCorsOptions } from '@fastify/cors'
import { FastifyInstance } from 'fastify'

/**
 * CORS com lista explícita de origens (nunca wildcard, nunca reflete a origem
 * recebida). `credentials: true` é necessário para o cookie de sessão HttpOnly;
 * por isso a lista de origens é a fronteira de confiança.
 */
export const buildCorsOptions = (origins: string[]): FastifyCorsOptions => ({
  origin: origins,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
  allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'X-Auth-Context'],
  credentials: true,
  maxAge: 600,
})

export const registerCors = (server: FastifyInstance, origins: string[]) => {
  return server.register(cors, buildCorsOptions(origins))
}
