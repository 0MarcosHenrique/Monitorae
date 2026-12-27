/**
 * Processo filho do teste de isolamento (testIsolation.test.ts). Recebe uma configuração de DESENVOLVIMENTO SIMULADA
 * (valores fictícios; nada escuta nessas portas neste cenário) e NUNCA consulta nem grava: só imprime o que a proteção
 * decidiu.
 */
const mode = process.argv[2]

const report = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`)
const where = (raw: string | undefined) => {
  const url = new URL(raw ?? 'http://missing.invalid')

  return `${url.hostname}:${url.port}`
}

;(async () => {
  // Um cliente criado cedo, como no incidente (import estático do Prisma antes de startTestApp). O construtor não conecta.
  await import('../../src/lib/prisma')

  if (mode === 'env-after-preload') {
    report({ database: where(process.env.DATABASE_URL), redis: where(process.env.REDIS_URL) })

    return
  }

  if (mode === 'start-with-early-client') {
    const { startTestApp } = await import('./integrationApp')

    try {
      await startTestApp()
      report({ rejected: false })
    } catch (error) {
      report({ rejected: true, message: (error as Error).message })
    }
  }
})().then(() => process.exit(0), (error) => {
  report({ crashed: String(error?.message ?? error) })
  process.exit(1)
})
