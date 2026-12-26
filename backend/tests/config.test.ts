import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { describe, it } from 'node:test'
import { ConfigError, loadConfig, readAuthConfig } from '../src/config/env'

const goodSecret = randomBytes(32).toString('hex')
const goodRedisPassword = randomBytes(16).toString('hex')

const validEnv = (overrides: Record<string, string | undefined> = {}) => ({
  AUTH_TOKEN_SECRET: goodSecret,
  DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/db',
  REDIS_URL: `redis://:${goodRedisPassword}@127.0.0.1:6379`,
  ...overrides,
})

const issuesOf = (env: Record<string, string | undefined>) => {
  try {
    loadConfig(env)
  } catch (error) {
    assert.ok(error instanceof ConfigError)

    return error.issues
  }

  assert.fail('expected ConfigError')
}

describe('AUTH_TOKEN_SECRET', () => {
  it('is required', () => {
    const issues = issuesOf(validEnv({ AUTH_TOKEN_SECRET: undefined }))

    assert.ok(issues.some((issue) => issue.includes('AUTH_TOKEN_SECRET is required')))
    assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: '' })).some((issue) => issue.includes('required')))
  })

  it('rejects known defaults and placeholders', () => {
    for (const value of ['change-me-in-production', 'monitorae-dev-secret', 'secret', '<gere-com-o-comando-acima>', 'REPLACE_ME_WITH_A_RANDOM_VALUE_123456']) {
      assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: value })).some((issue) => issue.startsWith('AUTH_TOKEN_SECRET')), value)
    }
  })

  it('rejects secrets shorter than 256 bits', () => {
    assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: randomBytes(16).toString('hex') })).some((i) => i.includes('256 bits')))
    assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: randomBytes(31).toString('base64url') })).some((i) => i.includes('256 bits')))
  })

  it('rejects repetitive and badly formatted secrets', () => {
    assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: 'a'.repeat(64) })).some((i) => i.includes('variety')))
    assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: ' ' + goodSecret })).some((i) => i.includes('whitespace')))
    assert.ok(issuesOf(validEnv({ AUTH_TOKEN_SECRET: 'not valid! ' + 'x'.repeat(60) })).some((i) => i.includes('AUTH_TOKEN_SECRET')))
  })

  it('accepts hex, base64 and base64url secrets with 32+ bytes', () => {
    for (const value of [goodSecret, randomBytes(32).toString('base64'), randomBytes(32).toString('base64url'), randomBytes(48).toString('hex')]) {
      assert.equal(loadConfig(validEnv({ AUTH_TOKEN_SECRET: value })).auth.secret, value)
    }
  })

  it('never echoes the secret value in error messages', () => {
    const marker = 'MARKER-super-secret-value-123456789'
    const error = (() => {
      try {
        readAuthConfig({ AUTH_TOKEN_SECRET: marker })
      } catch (e) {
        return e as ConfigError
      }
    })()

    assert.ok(error)
    assert.ok(!error.message.includes(marker))
  })
})

describe('AUTH_TOKEN_TTL_SECONDS', () => {
  it('defaults to 7 days and validates the range', () => {
    assert.equal(loadConfig(validEnv()).auth.ttlSeconds, 604800)
    assert.equal(loadConfig(validEnv({ AUTH_TOKEN_TTL_SECONDS: '3600' })).auth.ttlSeconds, 3600)

    for (const value of ['abc', '-5', '0', '59', '2592001', '1.5', '1e3']) {
      assert.ok(issuesOf(validEnv({ AUTH_TOKEN_TTL_SECONDS: value })).some((i) => i.includes('AUTH_TOKEN_TTL_SECONDS')), value)
    }
  })
})

describe('PORT', () => {
  it('defaults to 3001 and accepts valid ports', () => {
    assert.equal(loadConfig(validEnv()).port, 3001)
    assert.equal(loadConfig(validEnv({ PORT: '8080' })).port, 8080)
    assert.equal(loadConfig(validEnv({ PORT: '65535' })).port, 65535)
  })

  it('rejects invalid ports', () => {
    for (const value of ['0', '65536', '-1', 'abc', '30.5', '3001abc']) {
      assert.ok(issuesOf(validEnv({ PORT: value })).some((i) => i.startsWith('PORT')), value)
    }
  })
})

describe('CORS_ORIGINS', () => {
  it('defaults to the local frontend in development only', () => {
    assert.deepEqual(loadConfig(validEnv()).corsOrigins, ['http://localhost:3000'])
    assert.ok(issuesOf(validEnv({ NODE_ENV: 'production' })).some((i) => i.startsWith('CORS_ORIGINS is required')))
  })

  it('accepts an explicit list and normalizes it', () => {
    const config = loadConfig(validEnv({ CORS_ORIGINS: 'http://localhost:3000, https://app.example.com/ ,http://localhost:3000' }))

    assert.deepEqual(config.corsOrigins, ['http://localhost:3000', 'https://app.example.com'])
  })

  it('rejects wildcard, null, paths, credentials and non-http schemes', () => {
    for (const value of ['*', 'null', 'https://app.example.com/path', 'https://user:pw@app.example.com', 'ftp://app.example.com', 'not a url', 'https://ok.example.com,*']) {
      assert.ok(issuesOf(validEnv({ CORS_ORIGINS: value })).some((i) => i.startsWith('CORS_ORIGINS')), value)
    }
  })
})

describe('session cookies configuration', () => {
  it('uses plain cookie names and no Secure flag in development', () => {
    const { session } = loadConfig(validEnv())

    assert.deepEqual(session, { ttlSeconds: session.ttlSeconds, cookieName: 'monitorae_session', csrfCookieName: 'monitorae_csrf', secureCookies: false })
  })

  it('uses __Host- prefixed Secure cookies in production and requires https origins', () => {
    const { session } = loadConfig(validEnv({ NODE_ENV: 'production', CORS_ORIGINS: 'https://app.example.com' }))

    assert.equal(session.cookieName, '__Host-monitorae_session')
    assert.equal(session.csrfCookieName, '__Host-monitorae_csrf')
    assert.equal(session.secureCookies, true)
    assert.ok(issuesOf(validEnv({ NODE_ENV: 'production', CORS_ORIGINS: 'http://app.example.com' })).some((i) => i.includes('https in production')))
  })

  it('reuses AUTH_TOKEN_TTL_SECONDS as the absolute session lifetime', () => {
    assert.equal(loadConfig(validEnv({ AUTH_TOKEN_TTL_SECONDS: '7200' })).session.ttlSeconds, 7200)
  })
})

describe('REDIS_URL', () => {
  it('is required and must include a strong password', () => {
    assert.ok(issuesOf(validEnv({ REDIS_URL: undefined })).some((i) => i.includes('REDIS_URL is required')))
    assert.ok(issuesOf(validEnv({ REDIS_URL: 'redis://127.0.0.1:6379' })).some((i) => i.includes('password')))
    assert.ok(issuesOf(validEnv({ REDIS_URL: 'redis://:short@127.0.0.1:6379' })).some((i) => i.includes('password')))
    assert.ok(issuesOf(validEnv({ REDIS_URL: 'redis://:<gere-com-o-comando-acima>@127.0.0.1:6379' })).some((i) => i.startsWith('REDIS_URL')))
    assert.ok(issuesOf(validEnv({ REDIS_URL: 'http://127.0.0.1:6379' })).some((i) => i.includes('scheme')))
  })

  it('parses connection options, decoding percent-encoded passwords', () => {
    const config = loadConfig(validEnv({ REDIS_URL: 'redis://:p%40ss-with-special-chars-1@redis:6380/2' }))

    assert.equal(config.redis.host, 'redis')
    assert.equal(config.redis.port, 6380)
    assert.equal(config.redis.db, 2)
    assert.equal(config.redis.password, 'p@ss-with-special-chars-1')
    assert.equal(config.redis.maxRetriesPerRequest, null)
  })
})

describe('loadConfig', () => {
  it('returns a complete config for a valid environment', () => {
    const config = loadConfig(validEnv())

    assert.equal(config.isProduction, false)
    assert.equal(config.auth.secret, goodSecret)
  })

  it('requires DATABASE_URL and reports every problem at once', () => {
    const issues = issuesOf({ PORT: 'abc', CORS_ORIGINS: '*' })

    assert.ok(issues.length >= 5)
    assert.ok(issues.some((i) => i.includes('DATABASE_URL')))
    assert.ok(issues.some((i) => i.includes('AUTH_TOKEN_SECRET')))
    assert.ok(issues.some((i) => i.includes('REDIS_URL')))
  })
})
