/**
 * Pré-carregado (`--import`) antes de QUALQUER módulo de teste ou de `src/` (ver isolation.ts). Nada aqui conecta a nada.
 *  - DATABASE_URL: substituída SEMPRE por um valor bloqueado (porta 1). Sem isto o Prisma lê o `.env` por conta própria
 *    (banco de desenvolvimento) quando a variável não existe, ou usa a do shell. `startTestApp()` define a URL descartável
 *    depois, e só então os módulos de `src/` são importados.
 *  - REDIS_URL: só é substituída se existir no ambiente (um Redis de desenvolvimento exportado no shell). Quando não existe,
 *    `src/config` já recusa subir (REDIS_URL é obrigatória) e nada é criado; definir um valor sempre faria módulos que hoje
 *    falham cedo passarem a criar clientes que ficam tentando reconectar.
 */
import { BLOCKED_DATABASE_URL, BLOCKED_REDIS_URL } from './isolation'

process.env.DATABASE_URL = BLOCKED_DATABASE_URL

if (process.env.REDIS_URL) process.env.REDIS_URL = BLOCKED_REDIS_URL
