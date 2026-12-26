import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import Fastify, { FastifyInstance } from 'fastify'
import { registerCors } from '../src/plugins/cors'

let server: FastifyInstance

before(async () => {
  server = Fastify()
  registerCors(server, ['http://localhost:3000', 'https://app.example.com'])
  server.get('/ping', async () => ({ ok: true }))
  server.post('/echo', async () => ({ ok: true }))
  await server.ready()
})

after(async () => {
  await server.close()
})

describe('CORS', () => {
  it('allows an authorized origin with credentials (cookie sessions), never a wildcard', async () => {
    const response = await server.inject({ method: 'GET', url: '/ping', headers: { origin: 'https://app.example.com' } })

    assert.equal(response.headers['access-control-allow-origin'], 'https://app.example.com')
    assert.equal(response.headers['access-control-allow-credentials'], 'true')
    assert.match(String(response.headers.vary), /Origin/i)
  })

  it('does not authorize an unlisted origin (and never reflects it or uses a wildcard)', async () => {
    for (const origin of ['https://evil.example.com', 'http://localhost:3001', 'null', 'https://app.example.com.evil.com']) {
      const response = await server.inject({ method: 'GET', url: '/ping', headers: { origin } })

      assert.equal(response.headers['access-control-allow-origin'], undefined, origin)
    }
  })

  it('answers a preflight with X-CSRF-Token for an authorized origin', async () => {
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/echo',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-csrf-token,content-type',
      },
    })

    assert.equal(response.statusCode, 204)
    assert.equal(response.headers['access-control-allow-origin'], 'http://localhost:3000')
    assert.match(String(response.headers['access-control-allow-headers']).toLowerCase(), /x-csrf-token/)
    assert.match(String(response.headers['access-control-allow-methods']), /POST/)
    assert.notEqual(response.headers['access-control-allow-origin'], '*')
  })

  it('does not authorize a preflight from an unlisted origin', async () => {
    const response = await server.inject({
      method: 'OPTIONS',
      url: '/echo',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'x-csrf-token',
      },
    })

    assert.equal(response.headers['access-control-allow-origin'], undefined)
  })
})
