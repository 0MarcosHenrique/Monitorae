import { FastifyReply, FastifyRequest } from 'fastify'
import { verifyAuthToken } from '../services/auth'

declare module 'fastify' {
  interface FastifyRequest {
    userId: string
  }
}

export const requireAuth = async (request: FastifyRequest, reply: FastifyReply) => {
  const authorization = request.headers.authorization
  const token = authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : null
  const payload = token ? verifyAuthToken(token) : null

  if (!payload) {
    return reply.status(401).send({
      success: false,
      data: null,
      error: 'Unauthorized',
    })
  }

  request.userId = payload.userId
}
