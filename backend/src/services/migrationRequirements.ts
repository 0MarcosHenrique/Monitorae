import type { PrismaClient } from '@prisma/client'

/**
 * Migrations que o runtime de entrega DURÁVEL exige (01C.12B-4). O runtime só inicia se TODAS constarem como aplicadas e
 * concluídas em `_prisma_migrations`; do contrário falha fechado (nem dispatcher nem worker). Esta verificação é SÓ LEITURA:
 * nunca aplica migration (a aplicação é manual, ver docs/migrations.md). Um teste garante que esta lista está dentro de
 * `prisma/approved-migrations.txt` e existe em `prisma/migrations`.
 */
export const REQUIRED_DURABLE_MIGRATIONS: readonly string[] = [
  '20261228000000_add_alert_delivery',
  '20261229000000_harden_alert_delivery_guard',
  '20261230000000_allow_skipped_not_configured',
]

export class MigrationsPendingError extends Error {
  readonly missing: string[]

  constructor(missing: string[]) {
    // Só nomes de migration (identificadores do repositório): nenhuma URL, credencial ou dado do banco.
    super(`Durable alert delivery requires pending migrations to be applied first: ${missing.join(', ')}`)
    this.name = 'MigrationsPendingError'
    this.missing = missing
  }
}

export const verifyRequiredMigrations = async (db: Pick<PrismaClient, '$queryRaw'>, required: readonly string[] = REQUIRED_DURABLE_MIGRATIONS): Promise<void> => {
  let applied: Set<string>

  try {
    const rows = await db.$queryRaw<{ migration_name: string }[]>`SELECT "migration_name" FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL`

    applied = new Set(rows.map((row) => row.migration_name))
  } catch {
    // Tabela ausente ou banco inacessível: não dá para provar nada, então falha fechado com todas as exigidas.
    throw new MigrationsPendingError([...required])
  }

  const missing = required.filter((name) => !applied.has(name))

  if (missing.length > 0) throw new MigrationsPendingError(missing)
}
