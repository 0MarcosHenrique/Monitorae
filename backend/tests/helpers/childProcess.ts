import { spawn } from 'node:child_process'
import path from 'node:path'

export const backendDir = path.resolve(__dirname, '..', '..')

/** Ambiente mínimo para um processo filho: nada do ambiente do desenvolvedor vaza para o teste. */
export const cleanEnv = (overrides: Record<string, string> = {}) => {
  const base: Record<string, string> = {}

  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    const value = process.env[key]

    if (value !== undefined) {
      base[key] = value
    }
  }

  return { ...base, ...overrides }
}

export type RunResult = { code: number | null; stdout: string; stderr: string }

/** Executa um script TypeScript com tsx e espera o processo terminar. */
export const runScript = (script: string, env: Record<string, string>, timeoutMs = 60_000) => {
  return new Promise<RunResult>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script], { cwd: backendDir, env: cleanEnv(env) })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`timeout running ${script}`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}
