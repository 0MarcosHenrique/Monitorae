/**
 * Inventário somente leitura (01C.4). Lê de stdin um array JSON de monitores (ex.: saída de um SELECT) e imprime ids e
 * códigos de violação. Não acessa banco, rede nem escreve nada; não imprime URLs, headers ou bodies.
 *
 *   docker exec <postgres> sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "select coalesce(json_agg(e), '"'"'[]'"'"') from \"Endpoint\" e"' | npx tsx scripts/endpoint-inventory.ts
 */
import { buildInventory, type InventoryRow } from '../src/security/endpointInventory'

const chunks: Buffer[] = []

process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
process.stdin.on('end', () => {
  const rows = JSON.parse(Buffer.concat(chunks).toString('utf8')) as InventoryRow[]

  console.log(JSON.stringify(buildInventory(rows), null, 2))
})
