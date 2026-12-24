import { FastifyReply } from 'fastify'

export const sendSuccess = (reply: FastifyReply, data: unknown, statusCode = 200) => {
  return reply.status(statusCode).send({ success: true, data, error: null })
}

export const sendError = (reply: FastifyReply, error: unknown, statusCode: number) => {
  return reply.status(statusCode).send({ success: false, data: null, error })
}
