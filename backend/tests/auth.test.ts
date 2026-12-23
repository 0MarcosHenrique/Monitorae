import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { createAuthToken, createTokenService, hashPassword, verifyAuthToken, verifyPassword } from '../src/services/auth'

// Segredo aleatório só para estes testes (o serviço padrão lê do ambiente).
process.env.AUTH_TOKEN_SECRET = randomBytes(32).toString('hex')

const secretA = randomBytes(32).toString('hex')
const secretB = randomBytes(32).toString('hex')
const fixedNow = () => 1_800_000_000_000

const serviceA = createTokenService({ secret: secretA, ttlSeconds: 3600, now: fixedNow })

describe('auth service: passwords', () => {
  it('hashes and verifies passwords', () => {
    const hash = hashPassword('super-secret')

    assert.equal(verifyPassword('super-secret', hash), true)
    assert.equal(verifyPassword('wrong-secret', hash), false)
  })

  it('rejects malformed stored hashes without throwing', () => {
    assert.equal(verifyPassword('x', 'no-separator'), false)
    assert.equal(verifyPassword('x', 'salt:abcd'), false)
  })
})

describe('auth service: default token functions', () => {
  it('creates and verifies auth tokens', () => {
    const token = createAuthToken('user-123')
    const payload = verifyAuthToken(token)

    assert.equal(payload?.userId, 'user-123')
  })
})

describe('auth service: token verification', () => {
  it('accepts a valid token', () => {
    const payload = serviceA.verifyToken(serviceA.createToken('user-1'))

    assert.equal(payload?.userId, 'user-1')
    assert.equal(payload?.exp, 1_800_000_000 + 3600)
  })

  it('rejects a token with a tampered payload', () => {
    const [, signature] = serviceA.createToken('user-1').split('.')
    const forgedPayload = Buffer.from(JSON.stringify({ userId: 'admin', exp: 1_900_000_000 })).toString('base64url')

    assert.equal(serviceA.verifyToken(`${forgedPayload}.${signature}`), null)
  })

  it('rejects a token with a tampered signature', () => {
    const [payload, signature] = serviceA.createToken('user-1').split('.')
    const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)

    assert.equal(serviceA.verifyToken(`${payload}.${flipped}`), null)
  })

  it('rejects an expired token', () => {
    const token = serviceA.createToken('user-1')
    const later = createTokenService({ secret: secretA, ttlSeconds: 3600, now: () => fixedNow() + 3601 * 1000 })

    assert.equal(later.verifyToken(token), null)
  })

  it('rejects a token signed with a different key', () => {
    const serviceB = createTokenService({ secret: secretB, ttlSeconds: 3600, now: fixedNow })

    assert.equal(serviceA.verifyToken(serviceB.createToken('user-1')), null)
  })

  it('rejects signatures with the wrong length without throwing', () => {
    const [payload, signature] = serviceA.createToken('user-1').split('.')

    assert.equal(serviceA.verifyToken(`${payload}.${signature.slice(0, -4)}`), null)
    assert.equal(serviceA.verifyToken(`${payload}.${signature}AAAA`), null)
    assert.equal(serviceA.verifyToken(`${payload}.A`), null)
  })

  it('rejects malformed tokens without throwing', () => {
    const valid = serviceA.createToken('user-1')
    const malformed: unknown[] = [
      '',
      '.',
      'abc',
      'a.b.c',
      `${valid}.extra`,
      '!!!.???',
      `${valid.split('.')[0]}.`,
      `.${valid.split('.')[1]}`,
      'x'.repeat(5000),
      undefined,
      null,
      42,
      {},
    ]

    for (const token of malformed) {
      assert.equal(serviceA.verifyToken(token), null, `should reject ${String(token).slice(0, 20)}`)
    }
  })

  it('rejects a correctly signed token whose payload is invalid', () => {
    const sign = (value: string) => {
      const { createHmac } = require('node:crypto') as typeof import('node:crypto')

      return createHmac('sha256', secretA).update(value).digest('base64url')
    }
    const build = (payload: unknown) => {
      const encoded = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload)).toString('base64url')

      return `${encoded}.${sign(encoded)}`
    }

    assert.equal(serviceA.verifyToken(build('not-json{')), null)
    assert.equal(serviceA.verifyToken(build({ userId: '', exp: 1_900_000_000 })), null)
    assert.equal(serviceA.verifyToken(build({ userId: 123, exp: 1_900_000_000 })), null)
    assert.equal(serviceA.verifyToken(build({ userId: 'u', exp: 'soon' })), null)
    assert.equal(serviceA.verifyToken(build({ userId: 'u' })), null)
    assert.equal(serviceA.verifyToken(build(null)), null)
    assert.equal(serviceA.verifyToken(build({ userId: 'u', exp: 1_900_000_000 }))?.userId, 'u')
  })
})
