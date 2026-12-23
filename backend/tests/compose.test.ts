import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

const repoRoot = path.resolve(__dirname, '..', '..')
const composeFile = path.join(repoRoot, 'docker-compose.yml')
const hasDockerCli = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0

type ComposeConfig = {
  services: Record<string, { ports?: Array<{ host_ip?: string; published?: string; target: number }>; environment?: Record<string, string> }>
}

// O ambiente do shell tem precedência sobre o --env-file: remove variáveis do projeto
// para o resultado não depender da máquina de quem roda o teste.
const composeEnv = () => {
  const env: NodeJS.ProcessEnv = { ...process.env }

  for (const key of Object.keys(env)) {
    if (/^(POSTGRES_|REDIS_|AUTH_TOKEN_|CORS_|ALERT_|SMTP_|DISCORD_|TELEGRAM_|NEXT_PUBLIC_|DATABASE_URL|PORT$)/.test(key)) {
      delete env[key]
    }
  }

  return env
}

const compose = (envFileContent: string) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'monitorae-compose-'))
  const envFile = path.join(dir, 'test.env')

  writeFileSync(envFile, envFileContent)

  return spawnSync('docker', ['compose', '-f', composeFile, '--project-directory', repoRoot, '--env-file', envFile, 'config', '--format', 'json'], {
    encoding: 'utf8',
    env: composeEnv(),
  })
}

const fakeEnv = ['POSTGRES_USER=fakeuser', 'POSTGRES_PASSWORD=FAKE_PG_PASSWORD_0001', 'REDIS_PASSWORD=FAKE_REDIS_PASSWORD_0002', 'AUTH_TOKEN_SECRET=FAKE_AUTH_SECRET_0003'].join('\n')

describe('docker-compose.yml', { skip: !hasDockerCli && 'docker CLI not available' }, () => {
  it('does not publish Redis and restricts PostgreSQL to loopback', () => {
    const result = compose(fakeEnv)

    assert.equal(result.status, 0, result.stderr)

    const config = JSON.parse(result.stdout) as ComposeConfig

    assert.deepEqual(config.services.redis.ports ?? [], [])
    assert.ok(config.services.postgres.ports?.length)

    for (const port of config.services.postgres.ports ?? []) {
      assert.equal(port.host_ip, '127.0.0.1')
    }
  })

  it('refuses to run without database, Redis and auth secrets', () => {
    const result = compose('')

    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /required variable/)
  })

  it('passes the Redis password to the backend URL and CORS origins explicitly', () => {
    const config = JSON.parse(compose(fakeEnv).stdout) as ComposeConfig
    const env = config.services.backend.environment ?? {}

    assert.match(env.REDIS_URL, /^redis:\/\/:FAKE_REDIS_PASSWORD_0002@redis:6379$/)
    assert.equal(env.CORS_ORIGINS, 'http://localhost:3000')
    assert.equal(env.AUTH_TOKEN_SECRET, 'FAKE_AUTH_SECRET_0003')
  })
})

describe('versioned files', () => {
  it('contain no known default credentials or secrets', () => {
    const files = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' })
      .split('\n')
      .filter((file) => file && !/\.(png|ico|svg|jpg|lock)$/.test(file) && !file.endsWith('package-lock.json'))
    // Montados por concatenação para este arquivo não casar consigo mesmo.
    const needles = ['admin' + '123', 'monitorae-dev' + '-secret', 'change-me-in' + '-production']
    const offenders: string[] = []
    // Arquivos que citam esses valores de propósito, como entradas que devem ser REJEITADAS.
    const rejectionFixtures = new Set(['backend/src/config/env.ts', 'backend/tests/config.test.ts', 'backend/tests/startup.test.ts'])

    for (const file of files) {
      let content = ''

      try {
        content = readFileSync(path.join(repoRoot, file), 'utf8')
      } catch {
        continue
      }

      // A lista de bloqueio da validação precisa conter estes valores para poder rejeitá-los.
      if (rejectionFixtures.has(file)) {
        continue
      }

      for (const needle of needles) {
        if (content.includes(needle)) {
          offenders.push(`${file}: ${needle}`)
        }
      }
    }

    assert.deepEqual(offenders, [])
  })

  it('ignore real .env files but keep .env.example versioned', () => {
    const tracked = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' }).split('\n')

    assert.ok(tracked.includes('.env.example'))
    assert.ok(!tracked.some((file) => /(^|\/)\.env($|\.(?!example$))/.test(file)))
    assert.equal(spawnSync('git', ['check-ignore', '-q', '.env'], { cwd: repoRoot }).status, 0)
    assert.equal(spawnSync('git', ['check-ignore', '-q', 'backend/.env'], { cwd: repoRoot }).status, 0)
    assert.equal(spawnSync('git', ['check-ignore', '-q', '.env.example'], { cwd: repoRoot }).status, 1)
  })
})
