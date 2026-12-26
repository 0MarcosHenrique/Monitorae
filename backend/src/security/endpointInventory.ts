/**
 * Inventário (somente leitura) de monitores já cadastrados que violam a política atual. Reaproveita o mesmo schema da
 * API, então "viola" significa "seria recusado se fosse cadastrado hoje". Nunca altera nem apaga nada e o relatório
 * contém apenas ids e códigos de violação (nunca URLs, headers ou bodies).
 */
import { createEndpointSchema } from '../validators/endpoint'
import { LIMITS } from './limits'

export type InventoryRow = {
  id: string
  userId: string
  url: unknown
  method: unknown
  headers?: unknown
  body?: unknown
  expectedStatus?: unknown
  interval: unknown
  timeout: unknown
  expectedBodyContains?: unknown
  isActive: boolean
  name?: unknown
}

export type InventoryReport = {
  totalRows: number
  activeRows: number
  violating: { id: string; userId: string; active: boolean; codes: string[] }[]
  byCode: Record<string, number>
  usersOverQuota: { userId: string; activeMonitors: number }[]
}

export const inspectEndpointRow = (row: InventoryRow): string[] => {
  const result = createEndpointSchema.safeParse({
    name: typeof row.name === 'string' && row.name.length >= 3 ? row.name : 'inventory',
    url: row.url,
    method: row.method,
    headers: row.headers ?? undefined,
    body: row.body ?? undefined,
    expectedStatus: row.expectedStatus ?? [200],
    interval: row.interval,
    timeout: row.timeout,
    expectedBodyContains: row.expectedBodyContains ?? undefined,
  })

  if (result.success) return []

  const codes = result.error.issues.map((issue) => {
    const params = (issue as { params?: { code?: string } }).params

    return params?.code ?? `${String(issue.path[0] ?? 'FIELD').toUpperCase()}_INVALID`
  })

  return [...new Set(codes)]
}

export const buildInventory = (rows: readonly InventoryRow[]): InventoryReport => {
  const violating: InventoryReport['violating'] = []
  const byCode: Record<string, number> = {}
  const activePerUser = new Map<string, number>()

  for (const row of rows) {
    if (row.isActive) activePerUser.set(row.userId, (activePerUser.get(row.userId) ?? 0) + 1)

    const codes = inspectEndpointRow(row)

    if (codes.length > 0) {
      violating.push({ id: row.id, userId: row.userId, active: row.isActive, codes })

      for (const code of codes) byCode[code] = (byCode[code] ?? 0) + 1
    }
  }

  return {
    totalRows: rows.length,
    activeRows: rows.filter((row) => row.isActive).length,
    violating,
    byCode,
    usersOverQuota: [...activePerUser].filter(([, count]) => count > LIMITS.maxActiveMonitorsPerUser).map(([userId, activeMonitors]) => ({ userId, activeMonitors })),
  }
}
