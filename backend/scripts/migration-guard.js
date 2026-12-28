'use strict'
/**
 * Segurança operacional de migrations (01C.12B-1.2).
 *
 *   node scripts/migration-guard.js check   → verificação SOMENTE LEITURA usada na inicialização do backend. Nunca aplica nada.
 *   node scripts/migration-guard.js apply   → aplicação MANUAL (serviço `migrate` do compose, profile `migrate`).
 *
 * `check` não lê MIGRATE_CONFIRM e não tem caminho de código que execute `prisma migrate deploy`: ter a variável definida
 * não muda o comportamento. `apply` só roda para destino de desenvolvimento autorizado (ambiente, host, porta e nome do banco
 * validados e confirmados por um token que contém os três) e só aplica migrations listadas em prisma/approved-migrations.txt.
 * Nenhuma mensagem contém credenciais ou a URL completa.
 *
 * Códigos de saída: 0 ok; 2 destino/configuração recusados; 3 estado das migrations incompatível; 4 não foi possível verificar.
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

const backendDir = path.resolve(__dirname, '..')
const MIGRATIONS_DIR = path.join(backendDir, 'prisma', 'migrations')
const APPROVED_FILE = path.join(backendDir, 'prisma', 'approved-migrations.txt')
// Destinos de DESENVOLVIMENTO: o serviço `postgres` do compose e o loopback. Nada remoto, nada de produção.
const ALLOWED_HOSTS = new Set(['postgres', 'localhost', '127.0.0.1', '[::1]'])
const ALLOWED_QUERY = new Set(['schema', 'connect_timeout'])

class Refusal extends Error {
  constructor(code, message) {
    super(message)
    this.exitCode = code
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Destino
// ---------------------------------------------------------------------------------------------------------------------

const parseTarget = (rawUrl) => {
  if (!rawUrl) throw new Refusal(2, 'DATABASE_URL não está definida.')

  let url

  try {
    url = new URL(rawUrl)
  } catch {
    throw new Refusal(2, 'DATABASE_URL não é uma URL válida.')
  }

  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') throw new Refusal(2, 'O destino não é um PostgreSQL.')

  return {
    url,
    host: url.hostname.toLowerCase(),
    port: url.port === '' ? 5432 : Number(url.port),
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
  }
}

const describe = (target) => `${target.host}:${target.port}/${target.database}`
const expectedConfirmation = (target) => `apply:${describe(target)}`

/** Valida o destino de uma APLICAÇÃO manual. Lança Refusal(2) com mensagem sanitizada. */
const validateApplyTarget = (env) => {
  const target = parseTarget(env.DATABASE_URL)

  if (env.NODE_ENV === 'production') throw new Refusal(2, 'Recusado: NODE_ENV=production. Este fluxo é só para desenvolvimento.')
  if (env.MIGRATE_ENV !== 'development') throw new Refusal(2, 'Recusado: MIGRATE_ENV precisa ser "development" (ambiente não autorizado).')
  if (!ALLOWED_HOSTS.has(target.host)) throw new Refusal(2, `Recusado: host "${target.host}" não está na lista de destinos de desenvolvimento.`)
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw new Refusal(2, 'Recusado: porta inválida.')
  if (!/^[A-Za-z0-9_]{1,63}$/.test(target.database)) throw new Refusal(2, 'Recusado: nome de banco inválido.')

  // Parâmetros como `host=` redirecionariam a conexão real para outro destino.
  for (const key of target.url.searchParams.keys()) {
    if (!ALLOWED_QUERY.has(key)) throw new Refusal(2, `Recusado: parâmetro de conexão "${key}" não é permitido.`)
  }

  const confirmation = env.MIGRATE_CONFIRM

  if (!confirmation) {
    throw new Refusal(2, `Confirmação ausente. Destino: ${describe(target)}. Para aplicar, defina MIGRATE_CONFIRM=${expectedConfirmation(target)}.`)
  }

  if (confirmation !== expectedConfirmation(target)) {
    throw new Refusal(2, `Confirmação incorreta para o destino ${describe(target)}. Nada foi aplicado.`)
  }

  return target
}

// ---------------------------------------------------------------------------------------------------------------------
// Estado das migrations (leitura)
// ---------------------------------------------------------------------------------------------------------------------

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex')

/** Aceita o arquivo como está, ou só com finais de linha trocados (checkout em Windows não é "edição"). */
const checksumsOf = (file) => {
  const raw = fs.readFileSync(file)
  const lf = Buffer.from(raw.toString('utf8').replace(/\r\n/g, '\n'), 'utf8')
  const crlf = Buffer.from(lf.toString('utf8').replace(/\n/g, '\r\n'), 'utf8')

  return new Set([sha256(raw), sha256(lf), sha256(crlf)])
}

const diskMigrations = (dir = MIGRATIONS_DIR) =>
  fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d{14}_/.test(entry.name) && fs.existsSync(path.join(dir, entry.name, 'migration.sql')))
    .map((entry) => ({ name: entry.name, checksums: checksumsOf(path.join(dir, entry.name, 'migration.sql')) }))
    .sort((a, b) => (a.name < b.name ? -1 : 1))

/** Função pura: compara o que há no disco com as linhas de `_prisma_migrations`. */
const computeState = (disk, rows) => {
  const failed = rows.filter((row) => !row.finished_at && !row.rolled_back_at).map((row) => row.migration_name)
  const applied = rows.filter((row) => row.finished_at && !row.rolled_back_at)
  const appliedNames = new Set(applied.map((row) => row.migration_name))
  const diskNames = new Set(disk.map((m) => m.name))
  const pending = disk.filter((m) => !appliedNames.has(m.name) && !failed.includes(m.name)).map((m) => m.name)
  const missingOnDisk = applied.filter((row) => !diskNames.has(row.migration_name)).map((row) => row.migration_name)
  const edited = applied.filter((row) => disk.some((m) => m.name === row.migration_name && !m.checksums.has(row.checksum))).map((row) => row.migration_name)
  const newestApplied = [...appliedNames].sort().pop() ?? ''
  const outOfOrder = pending.filter((name) => name < newestApplied)

  return { pending, failed, missingOnDisk, edited, outOfOrder, ok: !pending.length && !failed.length && !missingOnDisk.length && !edited.length && !outOfOrder.length }
}

const connectionMessage = (error) => {
  const code = error && (error.errorCode || error.code)
  const known = {
    P1000: 'credenciais recusadas pelo banco',
    P1001: 'servidor de banco inacessível',
    P1002: 'tempo esgotado ao contatar o banco',
    P1003: 'o banco informado não existe',
    P1017: 'o servidor encerrou a conexão',
  }

  return { transient: code === 'P1001' || code === 'P1002' || code === 'P1017', text: known[code] ?? `erro inesperado (${typeof code === 'string' ? code : 'sem código'})` }
}

const readRows = async (rawUrl) => {
  const { PrismaClient } = require('@prisma/client')
  const url = new URL(rawUrl)

  if (!url.searchParams.has('connect_timeout')) url.searchParams.set('connect_timeout', '5')

  const client = new PrismaClient({ datasources: { db: { url: url.toString() } }, log: [] })

  try {
    return await client.$queryRawUnsafe('SELECT "migration_name", "checksum", "finished_at", "rolled_back_at" FROM "_prisma_migrations"')
  } catch (error) {
    // Tabela inexistente (banco vazio): nada aplicado.
    if (error && error.meta && (error.meta.code === '42P01' || /_prisma_migrations/.test(String(error.meta.message || '')))) return []
    throw error
  } finally {
    await client.$disconnect().catch(() => undefined)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const loadState = async (env, { attempts = 1, delayMs = 2000 } = {}) => {
  let last

  for (let i = 0; i < attempts; i++) {
    try {
      return computeState(diskMigrations(), await readRows(env.DATABASE_URL))
    } catch (error) {
      last = connectionMessage(error)

      if (!last.transient || i === attempts - 1) break
      await sleep(delayMs)
    }
  }

  throw new Refusal(4, `Não foi possível verificar o estado das migrations: ${last.text}. A aplicação não será iniciada.`)
}

const describeState = (state) => {
  const parts = []

  if (state.pending.length) parts.push(`pendentes: ${state.pending.join(', ')}`)
  if (state.failed.length) parts.push(`com falha: ${state.failed.join(', ')}`)
  if (state.missingOnDisk.length) parts.push(`aplicadas mas ausentes no código: ${state.missingOnDisk.join(', ')}`)
  if (state.edited.length) parts.push(`editadas depois de aplicadas: ${state.edited.join(', ')}`)
  if (state.outOfOrder.length) parts.push(`fora de ordem: ${state.outOfOrder.join(', ')}`)

  return parts.join('; ')
}

// ---------------------------------------------------------------------------------------------------------------------
// Comandos
// ---------------------------------------------------------------------------------------------------------------------

/** Verificação da inicialização: somente leitura. Não consulta MIGRATE_CONFIRM e não aplica nada, em nenhuma circunstância. */
const check = async (env, log) => {
  const target = parseTarget(env.DATABASE_URL)
  const state = await loadState(env, { attempts: Number(env.DB_CHECK_ATTEMPTS) > 0 ? Number(env.DB_CHECK_ATTEMPTS) : 5 })

  if (!state.ok) {
    throw new Refusal(
      3,
      `Inicialização recusada para ${describe(target)}. Migrations ${describeState(state)}. ` +
        'A inicialização NUNCA aplica migrations. Revise e aplique manualmente (ver docs/migrations.md): ' +
        `docker compose --profile migrate run --rm -e MIGRATE_CONFIRM=${expectedConfirmation(target)} migrate`,
    )
  }

  log(`Migrations compatíveis com o código (${describe(target)}). Iniciando.`)
}

const readApproved = () =>
  new Set(
    fs
      .readFileSync(APPROVED_FILE, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#')),
  )

const sanitize = (text, env) => {
  let out = String(text).replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '[url-removida]')

  try {
    const url = new URL(env.DATABASE_URL)

    for (const secret of [decodeURIComponent(url.password), url.password]) if (secret) out = out.split(secret).join('[removido]')
  } catch {
    // sem URL válida não há o que mascarar
  }

  return out
}

const runDeploy = (env, log) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'], {
      cwd: backendDir,
      env: { PATH: process.env.PATH ?? process.env.Path ?? '', SystemRoot: process.env.SystemRoot ?? '', DATABASE_URL: env.DATABASE_URL },
    })
    const pipe = (chunk) => String(chunk).split(/\r?\n/).filter(Boolean).forEach((line) => log(sanitize(line, env)))

    child.stdout.on('data', pipe)
    child.stderr.on('data', pipe)
    child.on('error', () => reject(new Refusal(4, 'Não foi possível executar o Prisma CLI.')))
    child.on('close', (code) => resolve(code))
  })

/** Aplicação manual: destino validado + confirmação + somente migrations aprovadas. */
const apply = async (env, log) => {
  const target = validateApplyTarget(env)
  const state = await loadState(env)

  if (state.failed.length || state.missingOnDisk.length || state.edited.length || state.outOfOrder.length) {
    throw new Refusal(3, `Recusado: o histórico de migrations de ${describe(target)} exige correção manual (${describeState(state)}).`)
  }

  if (!state.pending.length) {
    log(`Nada a aplicar em ${describe(target)}.`)

    return
  }

  const approved = readApproved()
  const unapproved = state.pending.filter((name) => !approved.has(name))

  if (unapproved.length) {
    throw new Refusal(2, `Recusado: migration(s) não aprovada(s) em prisma/approved-migrations.txt: ${unapproved.join(', ')}.`)
  }

  log(`Aplicando em ${describe(target)}: ${state.pending.join(', ')}`)

  const code = await runDeploy(env, log)
  const after = await loadState(env)

  if (code !== 0 || !after.ok) throw new Refusal(3, `A aplicação não terminou com sucesso (${describeState(after) || `prisma saiu com ${code}`}).`)

  log('Migrations aplicadas e verificadas.')
}

const main = async (argv, env) => {
  const log = (line) => process.stdout.write(`[migration-guard] ${line}\n`)
  const command = argv[2]

  try {
    if (command === 'check') await check(env, log)
    else if (command === 'apply') await apply(env, log)
    else if (command === 'deploy-disabled') throw new Refusal(2, 'O script prisma:deploy foi desativado: a inicialização nunca aplica migrations. Use `db:check` para verificar e o serviço manual `migrate` para aplicar (docs/migrations.md).')
    else throw new Refusal(2, 'Uso: migration-guard.js check|apply')

    return 0
  } catch (error) {
    if (error instanceof Refusal) {
      process.stderr.write(`[migration-guard] ${sanitize(error.message, env)}\n`)

      return error.exitCode
    }

    process.stderr.write('[migration-guard] Falha inesperada; nada foi aplicado.\n')

    return 4
  }
}

module.exports = { Refusal, parseTarget, validateApplyTarget, expectedConfirmation, computeState, diskMigrations, sanitize, check, apply, main }

if (require.main === module) {
  main(process.argv, process.env).then((code) => process.exit(code))
}
