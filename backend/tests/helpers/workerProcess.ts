/**
 * Worker REAL em um processo Node separado (BullMQ + Redis + Postgres descartáveis). O processo é sempre um filho
 * criado pelo próprio teste e só é encerrado pelo handle do `spawn` (PID conhecido), nunca por nome.
 * A única simulação: `outboundHttp.request` é trocado por um cliente de teste (DNS falso → servidor local), como nos
 * demais testes de integração do checker.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { backendDir, cleanEnv } from './childProcess'
import type { TestInfra } from './testInfra'

export type WorkerProcess = { child: ChildProcess; pid: number; output: string[]; kill: () => Promise<void> }

export const startWorkerProcess = async (infra: TestInfra, extraEnv: Record<string, string> = {}): Promise<WorkerProcess> => {
  const script = path.join(backendDir, 'tests', 'helpers', 'workerChild.ts')
  const child = spawn(process.execPath, ['--import', 'tsx', script], {
    cwd: backendDir,
    env: cleanEnv({ NODE_ENV: 'test', DATABASE_URL: infra.databaseUrl, REDIS_URL: infra.redisUrl, AUTH_TOKEN_SECRET: infra.authSecret, CORS_ORIGINS: 'http://localhost:3000', ...extraEnv }),
  })
  const output: string[] = []
  const collect = (chunk: Buffer) => output.push(...String(chunk).split('\n').filter(Boolean))

  child.stdout.on('data', collect)
  child.stderr.on('data', collect)

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('worker process did not become ready')), 60_000)
    const poll = setInterval(() => {
      if (output.some((line) => line.includes('WORKER_READY'))) {
        clearInterval(poll)
        clearTimeout(timer)
        resolve()
      }
    }, 50)

    child.once('exit', () => reject(new Error('worker process exited early')))
  })

  return {
    child,
    pid: child.pid!,
    output,
    kill: () =>
      new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve()

        child.once('exit', () => resolve())
        child.kill('SIGKILL')
      }),
  }
}
