/**
 * Isolamento dos testes (01C.11.1): testes NEGATIVOS da proteção que impede um teste de falar com o banco/Redis de
 * desenvolvimento. Nada aqui usa Docker nem conecta a banco algum: a configuração de desenvolvimento é SIMULADA (valores
 * fictícios), os processos filhos nunca consultam nem gravam, e a recusa tem de acontecer antes de qualquer infraestrutura.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'
import { backendDir, cleanEnv } from './helpers/childProcess'
import { assertDisposableDatabase, assertDisposableRedis, assertNoEarlyClients, BLOCKED_DATABASE_URL, BLOCKED_REDIS_URL } from './helpers/isolation'

const SIMULATED_DEV = { DATABASE_URL: 'postgresql://dev:dev-simulated@127.0.0.1:5433/monitorae', REDIS_URL: 'redis://:dev-simulated-dev-simulated-dev-simulated@127.0.0.1:6379' }
const child = (mode: string, flags: string[]) =>
  new Promise<{ code: number | null; out: string; err: string; ms: number }>((resolve, reject) => {
    const started = Date.now()
    const proc = spawn(process.execPath, ['--import', 'tsx', ...flags, path.join(backendDir, 'tests', 'helpers', 'isolationChild.ts'), mode], { cwd: backendDir, env: cleanEnv({ NODE_ENV: 'test', ...SIMULATED_DEV }) })
    let out = ''
    let err = ''
    const timer = setTimeout(() => (proc.kill(), reject(new Error('timeout'))), 60_000)

    proc.stdout.on('data', (chunk) => (out += chunk))
    proc.stderr.on('data', (chunk) => (err += chunk))
    proc.on('close', (code) => (clearTimeout(timer), resolve({ code, out, err, ms: Date.now() - started })))
  })
const last = (out: string) => JSON.parse(out.trim().split('\n').pop() as string)

describe('test isolation: development configuration is refused before any query or write', () => {
  it('1: development-like database URLs are rejected; only a loopback, test-named, non-development-port database is accepted', () => {
    for (const bad of [
      SIMULATED_DEV.DATABASE_URL, // porta e nome de desenvolvimento
      'postgresql://u:p@127.0.0.1:5432/monitorae_test_abc', // porta de desenvolvimento, mesmo com nome de teste
      'postgresql://u:p@127.0.0.1:54999/monitorae', // porta qualquer, nome de desenvolvimento
      'postgresql://u:p@db.example.com:54999/monitorae_test_abc', // host remoto
      'postgresql://u:p@127.0.0.1/monitorae_test_abc', // porta implícita (5432)
      BLOCKED_DATABASE_URL,
    ]) {
      assert.throws(() => assertDisposableDatabase(bad), /not a disposable test database/, bad.replace(/:\/\/.*@/, '://***@'))
    }

    assert.doesNotThrow(() => assertDisposableDatabase('postgresql://testuser:x@127.0.0.1:55123/monitorae_test_a1b2c3d4'))
  })

  it('2: development-like Redis URLs are rejected', () => {
    for (const bad of [SIMULATED_DEV.REDIS_URL, 'redis://:p@redis.example.com:55123', 'redis://:p@127.0.0.1', BLOCKED_REDIS_URL]) {
      assert.throws(() => assertDisposableRedis(bad), /not a disposable test Redis/)
    }

    assert.doesNotThrow(() => assertDisposableRedis('redis://:x@127.0.0.1:55124'))
  })

  it('3: an already-created PrismaClient (possibly bound to the development database) blocks startTestApp before any infrastructure', () => {
    const globals = globalThis as { prisma?: unknown }
    const previous = globals.prisma

    try {
      delete globals.prisma
      assert.doesNotThrow(() => assertNoEarlyClients())
      globals.prisma = {}
      assert.throws(() => assertNoEarlyClients(), /PrismaClient was created before the disposable test configuration/)
    } finally {
      globals.prisma = previous
    }
  })

  it('4: real process, simulated development config, Prisma imported early (the incident): startTestApp refuses at once, without starting Docker or querying', async () => {
    const run = await child('start-with-early-client', [])

    assert.equal(run.code, 0, run.err)

    const report = last(run.out)

    assert.equal(report.rejected, true, 'startTestApp accepted a process whose Prisma client was created before the disposable config')
    assert.match(report.message, /PrismaClient was created before the disposable test configuration/)
    assert.ok(run.ms < 30_000, 'the refusal must not wait for containers')
  })

  it('5: with the preload (the npm test script), the simulated development URLs never reach any module: they are replaced by blocked ones', async () => {
    const run = await child('env-after-preload', ['--import', pathToFileURL(path.join(backendDir, 'tests', 'helpers', 'isolationPreload.ts')).href])

    assert.equal(run.code, 0, run.err)
    assert.deepEqual(last(run.out), { database: '127.0.0.1:1', redis: '127.0.0.1:1' })
  })

  it('6: the npm test script loads the preload, so the protection is on for the whole suite', () => {
    const scripts = JSON.parse(readFileSync(path.join(backendDir, 'package.json'), 'utf8')).scripts as Record<string, string>

    assert.match(scripts.test, /--import \.\/tests\/helpers\/isolationPreload\.ts/)
  })
})
