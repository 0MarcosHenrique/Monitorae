import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { hashPassword, verifyPassword } from '../src/services/auth'
import * as authModule from '../src/services/auth'

// Contrato alterado de propósito na 01B: não há mais tokens Bearer assinados (stateless).
// A autenticação de requisições é feita por sessões opacas (session.test.ts / auth.integration.test.ts).
describe('auth service: passwords', () => {
  it('hashes and verifies passwords', () => {
    const hash = hashPassword('super-secret')

    assert.equal(verifyPassword('super-secret', hash), true)
    assert.equal(verifyPassword('wrong-secret', hash), false)
  })

  it('uses a random salt per hash', () => {
    assert.notEqual(hashPassword('same-password'), hashPassword('same-password'))
  })

  it('rejects malformed stored hashes without throwing', () => {
    assert.equal(verifyPassword('x', 'no-separator'), false)
    assert.equal(verifyPassword('x', 'salt:abcd'), false)
  })

  it('no longer exposes the Bearer token service', () => {
    for (const name of ['createAuthToken', 'verifyAuthToken', 'createTokenService']) {
      assert.equal(name in authModule, false, name)
    }
  })
})
