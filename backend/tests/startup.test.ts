import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { backendDir, cleanEnv, runScript } from './helpers/childProcess'

const goodSecret = randomBytes(32).toString('hex')
const redisPassword = randomBytes(16).toString('hex')

const baseEnv = {
  DATABASE_URL: 'postgresql://user:pw@127.0.0.1:1/unreachable',
  REDIS_URL: `redis://:${redisPassword}@127.0.0.1:1`,
}

describe('server startup configuration', () => {
  it('refuses to start without AUTH_TOKEN_SECRET', async () => {
    const result = await runScript('src/server.ts', { ...baseEnv, PORT: '39871' })

    assert.equal(result.code, 1)
    assert.match(result.stderr, /AUTH_TOKEN_SECRET is required/)
    assert.doesNotMatch(result.stdout, /Server is running/)
  })

  it('refuses to start with a placeholder secret and does not echo it', async () => {
    const result = await runScript('src/server.ts', { ...baseEnv, AUTH_TOKEN_SECRET: 'change-me-in-production' })

    assert.equal(result.code, 1)
    assert.match(result.stderr, /placeholder or a known default/)
    assert.doesNotMatch(result.stderr + result.stdout, /change-me-in-production/)
  })

  it('refuses to start with an invalid port, wildcard CORS and Redis without password, reporting all problems', async () => {
    const result = await runScript('src/server.ts', {
      DATABASE_URL: baseEnv.DATABASE_URL,
      REDIS_URL: 'redis://127.0.0.1:1',
      AUTH_TOKEN_SECRET: goodSecret,
      PORT: 'not-a-port',
      CORS_ORIGINS: '*',
    })

    assert.equal(result.code, 1)
    assert.match(result.stderr, /PORT must be/)
    assert.match(result.stderr, /CORS_ORIGINS entry #1/)
    assert.match(result.stderr, /REDIS_URL must include a password/)
    assert.doesNotMatch(result.stderr + result.stdout, new RegExp(goodSecret))
    assert.doesNotMatch(result.stdout, /Server is running/)
  })

  it('passes the configuration stage with a valid secret and opens the configured port', async () => {
    const port = 39000 + Math.floor(Math.random() * 900)
    const env = { ...baseEnv, AUTH_TOKEN_SECRET: goodSecret, PORT: String(port) }

    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: backendDir, env: cleanEnv(env) })
      let collected = ''
      const timer = setTimeout(() => {
        child.kill()
        reject(new Error(`server did not report readiness. Output so far: ${collected.slice(0, 500)}`))
      }, 40_000)
      const onData = (chunk: Buffer) => {
        collected += chunk
        if (collected.includes(`Server is running on port ${port}`)) {
          clearTimeout(timer)
          child.kill()
          resolve(collected)
        }
      }

      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
    })

    assert.doesNotMatch(output, /\[CONFIG\]/)
    assert.doesNotMatch(output, new RegExp(goodSecret))
    assert.doesNotMatch(output, new RegExp(redisPassword))
  })
})
