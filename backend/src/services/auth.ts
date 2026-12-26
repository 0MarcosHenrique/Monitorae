import { randomBytes, scryptSync, timingSafeEqual } from 'crypto'

/**
 * Hash e verificação de senha (scrypt). A autenticação de requisições é feita
 * por sessões opacas (services/session.ts), não por tokens assinados.
 */

export const hashPassword = (password: string) => {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')

  return `${salt}:${hash}`
}

export const verifyPassword = (password: string, storedHash: string) => {
  const [salt, hash] = storedHash.split(':')

  if (!salt || !hash) {
    return false
  }

  const derived = scryptSync(password, salt, 64)
  const stored = Buffer.from(hash, 'hex')

  if (derived.length !== stored.length) {
    return false
  }

  return timingSafeEqual(derived, stored)
}
