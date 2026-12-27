/**
 * Isolamento dos testes de integração (01C.11.1). Um teste NUNCA pode falar com o Postgres/Redis de desenvolvimento.
 *
 * Contexto do incidente: `src/lib/prisma.ts` cria o `PrismaClient` no import e o Prisma lê o `.env` por conta própria. Um
 * teste que importava o Prisma ANTES de `startTestApp()` ficou ligado ao banco de desenvolvimento e gravou lá, enquanto
 * as asserções passavam (tudo usava o mesmo cliente errado).
 *
 * Três camadas, todas ANTES da primeira consulta ou gravação:
 *  1. `isolationPreload.ts` (carregado por `--import` no script `npm test`): troca DATABASE_URL/REDIS_URL por valores
 *     BLOQUEADOS (porta 1) antes de qualquer módulo carregar. Um cliente criado cedo não alcança nada.
 *  2. `assertNoEarlyClients()`: `startTestApp()` recusa começar se um PrismaClient já existe (o singleton fica em
 *     `globalThis.prisma`), pois ele foi configurado antes da URL descartável.
 *  3. `assertDisposableDatabase/Redis()`: lista fechada do que é aceito como descartável (loopback, nome de teste, portas
 *     fora das de desenvolvimento).
 */
export const BLOCKED_DATABASE_URL = 'postgresql://blocked:blocked@127.0.0.1:1/blocked_by_test_isolation'
export const BLOCKED_REDIS_URL = 'redis://:blocked-by-test-isolation-blocked-by-test-isolation@127.0.0.1:1'
const DEVELOPMENT_PORTS = ['5432', '5433', '6379', '6380']
/** Os descartáveis usam portas efêmeras do Docker; porta vazia (padrão do serviço) ou reservada (<1024, ex.: a porta 1 dos valores bloqueados) é recusada. */
const isEphemeralPort = (port: string) => Number(port) >= 1024
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]', '::1']

export const assertNoEarlyClients = () => {
  if ((globalThis as { prisma?: unknown }).prisma) {
    throw new Error('Refusing to run: a PrismaClient was created before the disposable test configuration (a test imported src/lib/prisma, or a module that does, before startTestApp). It could be bound to the development database.')
  }
}

/** Recusa qualquer banco que não seja claramente o descartável deste teste. */
export const assertDisposableDatabase = (databaseUrl: string) => {
  const url = new URL(databaseUrl)
  const database = url.pathname.replace(/^\//, '')

  if (!LOOPBACK.includes(url.hostname) || !database.startsWith('monitorae_test_') || DEVELOPMENT_PORTS.includes(url.port) || !isEphemeralPort(url.port)) {
    throw new Error('Refusing to run: DATABASE_URL is not a disposable test database.')
  }
}

/** Recusa qualquer Redis que não seja claramente o descartável deste teste (loopback, porta fora das de desenvolvimento). */
export const assertDisposableRedis = (redisUrl: string) => {
  const url = new URL(redisUrl)

  if (!LOOPBACK.includes(url.hostname) || DEVELOPMENT_PORTS.includes(url.port) || !isEphemeralPort(url.port)) {
    throw new Error('Refusing to run: REDIS_URL is not a disposable test Redis.')
  }
}
