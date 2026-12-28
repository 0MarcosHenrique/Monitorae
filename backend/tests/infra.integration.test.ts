/**
 * Testes de infraestrutura com recursos DESCARTÁVEIS.
 *
 * Sobem um Redis e um PostgreSQL novos (nomes únicos, portas aleatórias em 127.0.0.1, sem volumes) com
 * `docker run`, e os param no final. Nunca tocam nos containers nem nos volumes do ambiente de
 * desenvolvimento. Pulados automaticamente quando o daemon do Docker não está disponível.
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import Redis from 'ioredis'
import { backendDir, cleanEnv } from './helpers/childProcess'

const dockerReady = spawnSync('docker', ['info'], { encoding: 'utf8' }).status === 0
const suffix = randomBytes(4).toString('hex')
const redisName = `monitorae-test-redis-${suffix}`
const pgName = `monitorae-test-pg-${suffix}`
const redisPassword = randomBytes(16).toString('hex')
const pgPassword = randomBytes(16).toString('hex')
const authSecret = randomBytes(32).toString('hex')

let redisPort = 0
let pgPort = 0

const docker = (...args: string[]) => {
  const result = spawnSync('docker', args, { encoding: 'utf8' })

  if (result.status !== 0) {
    throw new Error(`docker ${args[0]} failed: ${result.stderr.trim().split('\n')[0]}`)
  }

  return result.stdout.trim()
}

const hostPort = (name: string, containerPort: number) => {
  const mapping = docker('port', name, `${containerPort}/tcp`).split('\n')[0]

  return Number(mapping.split(':').pop())
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (check: () => Promise<boolean>, label: string, attempts = 60) => {
  for (let i = 0; i < attempts; i++) {
    try {
      if (await check()) {
        return
      }
    } catch {
      // ainda subindo
    }

    await sleep(1000)
  }

  throw new Error(`${label} did not become ready`)
}

const connectRaw = (password?: string) => {
  return new Redis({ host: '127.0.0.1', port: redisPort, password, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null })
}

before(async () => {
  if (!dockerReady) {
    return
  }

  // Mesma forma de inicialização do docker-compose.yml (senha via variável, exigida pelo servidor).
  docker('run', '-d', '--rm', '--name', redisName, '-e', `REDIS_PASSWORD=${redisPassword}`, '-p', '127.0.0.1::6379', 'redis:7', 'sh', '-c', 'exec redis-server --requirepass "$REDIS_PASSWORD"')
  docker('run', '-d', '--rm', '--name', pgName, '-e', 'POSTGRES_USER=testuser', '-e', `POSTGRES_PASSWORD=${pgPassword}`, '-e', 'POSTGRES_DB=monitorae_scratch', '-p', '127.0.0.1::5432', 'postgres:16')

  redisPort = hostPort(redisName, 6379)
  pgPort = hostPort(pgName, 5432)

  await waitFor(async () => {
    const client = connectRaw(redisPassword)

    try {
      await client.connect()

      return (await client.ping()) === 'PONG'
    } finally {
      client.disconnect()
    }
  }, 'redis')

  await waitFor(async () => spawnSync('docker', ['exec', pgName, 'pg_isready', '-U', 'testuser', '-d', 'monitorae_scratch'], { encoding: 'utf8' }).status === 0, 'postgres')
})

after(() => {
  if (!dockerReady) {
    return
  }

  // --rm remove os containers ao parar. Só param os containers criados por este teste.
  for (const name of [redisName, pgName]) {
    spawnSync('docker', ['stop', '-t', '2', name], { encoding: 'utf8' })
  }
})

const skip = !dockerReady && 'Docker daemon not available (infrastructure tests skipped)'

describe('disposable Redis with mandatory authentication', { skip }, () => {
  it('rejects unauthenticated connections', async () => {
    const client = connectRaw()

    try {
      // Com autenticação obrigatória o servidor recusa o cliente sem senha já na conexão.
      await assert.rejects(async () => {
        await client.connect()
        await client.set('k', 'v')
      })
    } finally {
      client.disconnect()
    }
  })

  it('rejects a wrong password', async () => {
    const client = connectRaw('definitely-not-the-password')

    try {
      await assert.rejects(async () => {
        await client.connect()
        await client.ping()
      })
    } finally {
      client.disconnect()
    }
  })

  it('accepts authenticated connections', async () => {
    const client = connectRaw(redisPassword)

    try {
      await client.connect()
      assert.equal(await client.ping(), 'PONG')
    } finally {
      client.disconnect()
    }
  })

  it('works with the compose healthcheck command (auth required)', () => {
    const authed = spawnSync('docker', ['exec', '-e', `REDISCLI_AUTH=${redisPassword}`, redisName, 'redis-cli', 'ping'], { encoding: 'utf8' })
    const anonymous = spawnSync('docker', ['exec', redisName, 'redis-cli', 'ping'], { encoding: 'utf8' })

    assert.match(authed.stdout, /PONG/)
    assert.doesNotMatch(anonymous.stdout, /PONG/)
    assert.match(anonymous.stdout + anonymous.stderr, /NOAUTH/)
  })
})

const fakeEndpoint = {
  id: '00000000-0000-4000-8000-000000000001',
  url: 'http://example.invalid/health',
  method: 'GET',
  headers: null,
  body: null,
  expectedStatus: [200],
  timeout: 5000,
  expectedBodyContains: null,
  interval: 60,
}

const runPrisma = (args: string[], databaseUrl: string) => {
  return new Promise<{ code: number | null; output: string }>((resolve) => {
    const child = spawn(process.execPath, [require.resolve('prisma/build/index.js'), ...args], { cwd: backendDir, env: cleanEnv({ DATABASE_URL: databaseUrl }) })
    let output = ''

    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    child.on('close', (code) => resolve({ code, output }))
  })
}

const scratchDatabaseUrl = () => `postgresql://testuser:${pgPassword}@127.0.0.1:${pgPort}/monitorae_scratch`

/**
 * 01C.9: o agendador só agenda monitores que existem e estão ativos (releitura após o upsert, como na API real). Estes testes
 * exercitam o agendador real no Redis autenticado, então o monitor precisa estar gravado no Postgres descartável (as
 * migrations são idempotentes; o teste "applies the migrations" abaixo continua valendo).
 */
const persistFakeEndpoint = async () => {
  const migrated = await runPrisma(['migrate', 'deploy'], scratchDatabaseUrl())

  assert.equal(migrated.code, 0, migrated.output)

  const { prisma } = await import('../src/lib/prisma')
  const user = await prisma.user.upsert({ where: { email: 'infra-scheduler@example.test' }, update: {}, create: { email: 'infra-scheduler@example.test', name: 'infra', slug: 'infra-scheduler' } })

  await prisma.endpoint.upsert({
    where: { id: fakeEndpoint.id },
    update: { isActive: true, interval: fakeEndpoint.interval },
    create: { id: fakeEndpoint.id, userId: user.id, name: 'infra scheduler', url: 'http://example.com/health', expectedStatus: [200], interval: fakeEndpoint.interval, timeout: 5000 },
  })
}

describe('application Redis consumers use the authenticated configuration', { skip }, () => {
  after(async () => {
    await (await import('../src/lib/prisma')).prisma.$disconnect()
  })

  before(() => {
    process.env.AUTH_TOKEN_SECRET = authSecret
    process.env.DATABASE_URL = `postgresql://testuser:${pgPassword}@127.0.0.1:${pgPort}/monitorae_scratch`
    process.env.REDIS_URL = `redis://:${redisPassword}@127.0.0.1:${redisPort}`
  })

  it('pub/sub, BullMQ queue and worker work with the shared options', async () => {
    const { createRedisClient, redisConnectionOptions } = await import('../src/lib/redis')
    const { Queue, Worker } = await import('bullmq')

    const publisher = createRedisClient('test-publisher')
    const subscriber = createRedisClient('test-subscriber')

    try {
      await subscriber.subscribe('endpoint-status-changed')
      const received = new Promise<string>((resolve) => subscriber.on('message', (_channel, message) => resolve(message)))

      await publisher.publish('endpoint-status-changed', JSON.stringify({ endpointId: 'x', status: 'DOWN' }))
      assert.match(await received, /DOWN/)
    } finally {
      publisher.disconnect()
      subscriber.disconnect()
    }

    const queueName = `test-queue-${suffix}`
    const queue = new Queue(queueName, { connection: redisConnectionOptions })
    const processed = new Promise<string>((resolve, reject) => {
      const worker = new Worker(queueName, async (job) => job.data.value, { connection: redisConnectionOptions })

      worker.on('completed', async (_job, result) => {
        await worker.close()
        resolve(result as string)
      })
      worker.on('failed', (_job, error) => reject(error))
    })

    try {
      await queue.add('check', { value: 'processed-ok' })
      assert.equal(await processed, 'processed-ok')
    } finally {
      await queue.close()
    }
  })

  it('the real scheduler creates ONE scheduler (repeatable job) on the authenticated Redis', async () => {
    const { addEndpointJob } = await import('../src/workers/scheduler')
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')

    await persistFakeEndpoint()
    await addEndpointJob(fakeEndpoint as never)

    const jobs = await healthCheckQueue.getRepeatableJobs()

    assert.equal(jobs.length, 1)
    assert.equal(jobs[0].every, '60000')

    await healthCheckQueue.removeJobScheduler(jobs[0].key)
  })

  // REL-05 (corrigido no 01C.6): antes o teste era `todo`, porque removeEndpointJob() filtrava por `job.id`, que o BullMQ
  // não devolve, e nunca removia nada.
  it('removeEndpointJob removes the repeatable job', async () => {
    const { addEndpointJob, removeEndpointJob } = await import('../src/workers/scheduler')
    const { healthCheckQueue } = await import('../src/workers/healthCheckQueue')

    try {
      await persistFakeEndpoint()
      await addEndpointJob(fakeEndpoint as never)
      assert.equal((await healthCheckQueue.getRepeatableJobs()).length, 1)
      await removeEndpointJob(fakeEndpoint.id)
      assert.equal((await healthCheckQueue.getRepeatableJobs()).length, 0)
    } finally {
      await healthCheckQueue.close()
    }
  })
})

describe('disposable PostgreSQL', { skip }, () => {
  it('applies the migrations with the configured credentials', async () => {
    const result = await runPrisma(['migrate', 'deploy'], `postgresql://testuser:${pgPassword}@127.0.0.1:${pgPort}/monitorae_scratch`)

    assert.equal(result.code, 0, result.output)
  })

  it('rejects a wrong password', async () => {
    const result = await runPrisma(['migrate', 'status'], `postgresql://testuser:wrong-password@127.0.0.1:${pgPort}/monitorae_scratch`)

    assert.notEqual(result.code, 0)
  })

  it('is not exposed beyond the loopback interface', () => {
    const mapping = docker('port', pgName, '5432/tcp')

    assert.match(mapping, /^127\.0\.0\.1:\d+/m)
    assert.doesNotMatch(mapping, /0\.0\.0\.0/)
  })
})
