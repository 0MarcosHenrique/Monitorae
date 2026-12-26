/**
 * Garante que a aplicação REAL (logger ativo) não escreve nos logs cookies, ids de sessão, segredos/tokens CSRF,
 * identificadores de contexto nem senhas, nem nos caminhos de sucesso nem nas falhas de sessão (Redis recusando comandos).
 * Valores descartáveis: nada aqui é credencial real.
 */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import Fastify from 'fastify'
import { after, before, describe, it } from 'node:test'
import { Writable } from 'node:stream'
import { loggerRedactOptions } from '../src/lib/safeLog'
import { runScript } from './helpers/childProcess'
import { dockerAvailable, startTestInfra, TestInfra } from './helpers/testInfra'
import Redis from 'ioredis'

const skip = !dockerAvailable() && 'Docker daemon not available (integration tests skipped)'
let infra: TestInfra
let raw: Redis

before(async () => {
  if (skip) return
  infra = await startTestInfra()
  raw = new Redis({ host: '127.0.0.1', port: infra.redisPort, password: infra.redisPassword })
})
after(() => {
  raw?.disconnect()
  infra?.cleanup()
})

const runApp = async () => {
  const pw = `SENTINEL_PW_${randomBytes(8).toString('hex')}`
  const env = {
    NODE_ENV: 'test',
    DATABASE_URL: infra.databaseUrl,
    REDIS_URL: infra.redisUrl,
    AUTH_TOKEN_SECRET: infra.authSecret,
    AUTH_TOKEN_TTL_SECONDS: '3600',
    CORS_ORIGINS: 'http://localhost:3000',
    SENTINEL_PW: pw,
  }
  const run = await runScript('tests/helpers/logScript.ts', env, 90_000)
  const all = `${run.stdout}\n${run.stderr}`
  const line = all.split('\n').find((candidate) => candidate.startsWith('SECRETS '))
  assert.ok(line, `child did not finish (exit ${run.code})`)
  const secrets = JSON.parse(line.slice('SECRETS '.length)) as Record<string, string>
  const logs = all.split('\n').filter((candidate) => !candidate.startsWith('SECRETS ')).join('\n')

  return { secrets, logs }
}

const assertClean = (secrets: Record<string, string>, logs: string) => {
  for (const [name, value] of Object.entries(secrets)) {
    assert.ok(value.length >= 8, `${name} was captured`)
    assert.equal(logs.includes(value), false, `${name} leaked into the logs`)
  }

  for (const sentinel of ['SENTINEL_FAKESESSION', 'SENTINEL_BADTOKEN', 'SENTINEL_FAKECONTEXT']) {
    assert.equal(logs.includes(sentinel), false, sentinel)
  }

  assert.doesNotMatch(logs, /set-cookie|x-csrf-token|x-auth-context|"cookie"/i)
  assert.ok(logs.split('\n').filter((line) => line.trim().startsWith('{')).length > 5, 'the app actually logged')
}

describe('application logs carry no secrets (real app, real logger)', { skip }, () => {
  it('normal flows: register, login (wrong/ok), bad CSRF, malformed JSON, fake cookie, fake context, logout', async () => {
    const { secrets, logs } = await runApp()

    assertClean(secrets, logs)
  })

  it('session failures (Redis refusing DEL) are logged sanitised and without secrets', async () => {
    await raw.call('ACL', 'SETUSER', 'default', '-del')

    try {
      const { secrets, logs } = await runApp()

      assertClean(secrets, logs)
      assert.match(logs, /Session operation failed/)
      assert.match(logs, /"operation":"(login|logout)"/)
      assert.doesNotMatch(logs, /NOPERM|EXECABORT|stack|at .*\.ts/i, 'raw Redis/stack details stay out of the logs')
    } finally {
      await raw.call('ACL', 'SETUSER', 'default', '+del')
    }
  })
})

describe('logger redaction configuration', () => {
  it('redacts sensitive headers even if a serializer exposes them (req and res structures)', async () => {
    const lines: string[] = []
    const stream = new Writable({ write: (chunk, _encoding, done) => (lines.push(String(chunk)), done()) })
    const app = Fastify({
      logger: {
        stream,
        redact: loggerRedactOptions,
        serializers: {
          // exposição deliberada dos headers, para provar que a redação cobre a estrutura real
          req: (req) => ({ method: req.method, url: req.url, headers: req.headers }),
          res: (reply) => ({ statusCode: reply.statusCode, headers: reply.getHeaders() }),
        },
      },
    })
    app.get('/x', async (_request, reply) => {
      reply.header('set-cookie', 'monitorae_session=SENTINEL_RES_COOKIE; HttpOnly')
      return { ok: true }
    })

    await app.inject({
      method: 'GET',
      url: '/x',
      headers: {
        cookie: 'monitorae_session=SENTINEL_REQ_COOKIE',
        authorization: 'Bearer SENTINEL_AUTHZ',
        'x-csrf-token': 'SENTINEL_CSRF_HEADER',
        'x-auth-context': 'SENTINEL_CONTEXT_HEADER',
        'x-harmless': 'visible',
      },
    })
    await app.close()

    const text = lines.join('')

    for (const sentinel of ['SENTINEL_REQ_COOKIE', 'SENTINEL_RES_COOKIE', 'SENTINEL_AUTHZ', 'SENTINEL_CSRF_HEADER', 'SENTINEL_CONTEXT_HEADER']) {
      assert.equal(text.includes(sentinel), false, sentinel)
    }

    assert.match(text, /\[REDACTED\]/)
    assert.match(text, /x-harmless/, 'non-sensitive headers are still logged (redaction is targeted)')
  })

  it('lists every sensitive path explicitly', () => {
    assert.deepEqual(
      [...loggerRedactOptions.paths].sort(),
      ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-auth-context"]', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]'].sort(),
    )
  })
})
