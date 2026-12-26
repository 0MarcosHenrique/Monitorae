/**
 * Infraestrutura DESCARTÁVEL para testes de integração: Postgres e Redis novos
 * (nomes únicos, portas aleatórias em 127.0.0.1, credenciais próprias, sem volumes).
 * Nunca toca nos containers/volumes de desenvolvimento e só remove o que ela mesma criou.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import Redis from 'ioredis'
import { backendDir, cleanEnv } from './childProcess'

export const dockerAvailable = () => spawnSync('docker', ['info'], { encoding: 'utf8' }).status === 0

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const docker = (...args: string[]) => {
  const result = spawnSync('docker', args, { encoding: 'utf8' })

  if (result.status !== 0) {
    throw new Error(`docker ${args[0]} failed: ${result.stderr.trim().split('\n')[0]}`)
  }

  return result.stdout.trim()
}

const hostPort = (name: string, containerPort: number) => {
  return Number(docker('port', name, `${containerPort}/tcp`).split('\n')[0].split(':').pop())
}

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

export type TestInfra = {
  redisName: string
  pgName: string
  redisPassword: string
  databaseUrl: string
  redisUrl: string
  redisPort: number
  pgPort: number
  authSecret: string
  stopRedis: () => void
  cleanup: () => void
}

/** Recusa qualquer banco que não seja claramente o descartável deste teste. */
export const assertDisposableDatabase = (databaseUrl: string) => {
  const url = new URL(databaseUrl)
  const database = url.pathname.replace(/^\//, '')

  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !database.startsWith('monitorae_test_') || ['5432', '5433'].includes(url.port)) {
    throw new Error('Refusing to run: DATABASE_URL is not a disposable test database.')
  }
}

export const startTestInfra = async (): Promise<TestInfra> => {
  const suffix = randomBytes(4).toString('hex')
  const redisName = `monitorae-test-redis-${suffix}`
  const pgName = `monitorae-test-pg-${suffix}`
  const redisPassword = randomBytes(16).toString('hex')
  const pgPassword = randomBytes(16).toString('hex')
  const authSecret = randomBytes(32).toString('hex')
  const database = `monitorae_test_${suffix}`

  const cleanup = () => {
    for (const name of [redisName, pgName]) {
      spawnSync('docker', ['stop', '-t', '2', name], { encoding: 'utf8' })
    }
  }

  try {
    docker('run', '-d', '--rm', '--name', redisName, '-e', `REDIS_PASSWORD=${redisPassword}`, '-p', '127.0.0.1::6379', 'redis:7', 'sh', '-c', 'exec redis-server --requirepass "$REDIS_PASSWORD"')
    docker('run', '-d', '--rm', '--name', pgName, '-e', 'POSTGRES_USER=testuser', '-e', `POSTGRES_PASSWORD=${pgPassword}`, '-e', `POSTGRES_DB=${database}`, '-p', '127.0.0.1::5432', 'postgres:16')

    const redisPort = hostPort(redisName, 6379)
    const pgPort = hostPort(pgName, 5432)
    const databaseUrl = `postgresql://testuser:${pgPassword}@127.0.0.1:${pgPort}/${database}`

    assertDisposableDatabase(databaseUrl)

    await waitFor(async () => {
      const client = new Redis({ host: '127.0.0.1', port: redisPort, password: redisPassword, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null })

      try {
        await client.connect()

        return (await client.ping()) === 'PONG'
      } finally {
        client.disconnect()
      }
    }, 'redis')

    // pg_isready responde antes do banco de teste existir de fato; confirmar com uma consulta real.
    await waitFor(async () => spawnSync('docker', ['exec', pgName, 'psql', '-U', 'testuser', '-d', database, '-tc', 'select 1'], { encoding: 'utf8' }).status === 0, 'postgres')

    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], { cwd: backendDir, env: cleanEnv({ DATABASE_URL: databaseUrl }) })
      let output = ''

      child.stdout.on('data', (chunk) => (output += chunk))
      child.stderr.on('data', (chunk) => (output += chunk))
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`prisma migrate deploy failed (exit ${code})`))))
      child.on('error', reject)
    })

    return {
      redisName,
      pgName,
      redisPassword,
      databaseUrl,
      redisUrl: `redis://:${redisPassword}@127.0.0.1:${redisPort}`,
      redisPort,
      pgPort,
      authSecret,
      stopRedis: () => {
        docker('stop', '-t', '1', redisName)
      },
      cleanup,
    }
  } catch (error) {
    cleanup()
    throw error
  }
}

export type TestRedis = {
  name: string
  password: string
  port: number
  cleanup: () => void
}

/** Somente um Redis descartável (sem Postgres): usado por testes que exercitam a camada de sessões diretamente. */
export const startTestRedis = async (): Promise<TestRedis> => {
  const suffix = randomBytes(4).toString('hex')
  const name = `monitorae-test-redis-${suffix}`
  const password = randomBytes(16).toString('hex')
  const cleanup = () => {
    spawnSync('docker', ['stop', '-t', '2', name], { encoding: 'utf8' })
  }

  try {
    docker('run', '-d', '--rm', '--name', name, '-e', `REDIS_PASSWORD=${password}`, '-p', '127.0.0.1::6379', 'redis:7', 'sh', '-c', 'exec redis-server --requirepass "$REDIS_PASSWORD"')

    const port = hostPort(name, 6379)

    await waitFor(async () => {
      const client = new Redis({ host: '127.0.0.1', port, password, lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null })

      try {
        await client.connect()

        return (await client.ping()) === 'PONG'
      } finally {
        client.disconnect()
      }
    }, 'redis')

    return { name, password, port, cleanup }
  } catch (error) {
    cleanup()
    throw error
  }
}
