import { randomUUID } from 'node:crypto'
import { Prisma, type PrismaClient } from '@prisma/client'
import { getConfiguredChannels, isChannelConfigured, type AlertChannel, type AlertInput } from './alertNotifier'

/**
 * Primitivas de persistência da entrega durável (01C.12B-1). NADA aqui chama provedor, Redis ou BullMQ, e nenhuma função
 * mantém transação aberta durante trabalho externo: cada uma é uma instrução SQL atômica (ou uma transação curta).
 * O fluxo de produção AINDA NÃO usa este módulo (o runner continua entregando inline); ver docs/alert-delivery.md.
 *
 * Tempo: todas as comparações usam o relógio do PostgreSQL (como o SKY-03), exceto quando o teste injeta `now`.
 *
 * MÁQUINA DE ESTADOS (a coluna `status` é a única fonte de verdade; `Alert.sent/sentAt` é espelho):
 *   PENDING --claimDue--> PROCESSING --beginAttempt (attempts+1, attemptStartedAt)--> [chamada externa]
 *   PROCESSING --completeSent--> SENT        (espelho Alert.sent=true na MESMA transação)
 *   PROCESSING --completeRetry--> PENDING | FAILED (esgotou maxAttempts)      [precisa de attemptStartedAt]
 *   PROCESSING --completeFailed--> FAILED    (erro permanente)                [precisa de attemptStartedAt]
 *   PROCESSING --releaseUnstarted--> PENDING | FAILED (infraFailures esgotado) [só SEM attemptStartedAt]
 *   PROCESSING --recoverExpired--> PENDING | FAILED
 *   PENDING | PROCESSING sem início --cancelUnstartedForEndpoint--> CANCELLED
 *   (criação) --> PENDING | SKIPPED (canal não configurado). SENT/FAILED/SKIPPED/CANCELLED são terminais (gatilho no banco).
 *
 * CONTADORES (ARC-02): `attempts` conta tentativas EFETIVAS (só sobe em beginAttempt, o instante em que a chamada externa
 * passa a ser possível). `infraFailures` conta reservas perdidas ANTES de iniciar (claim expirado, enqueue que falhou) e
 * tem teto próprio (`maxInfraFailures`), logo não existe retry infinito de infraestrutura e a indisponibilidade do Redis
 * não gasta tentativas de entrega. Um claim que expira DEPOIS de iniciado é "resultado desconhecido": a tentativa já foi
 * contada e o reenvio pode duplicar a mensagem externa (at-least-once, nunca exactly-once).
 *
 * DIREITO EXCLUSIVO DE INICIAR (ARC-03): `beginAttempt` é um UPDATE condicional (`attemptStartedAt IS NULL`, token, lease
 * vigente, PROCESSING). Duas chamadas com o MESMO token serializam no lock da linha; a segunda reavalia o predicado e não
 * atualiza nada. Só quem recebe a linha pode chamar o provedor.
 */
export type DeliveryStatus = 'PENDING' | 'PROCESSING' | 'SENT' | 'FAILED' | 'SKIPPED' | 'CANCELLED'

export type DeliveryRow = {
  id: string
  alertId: string
  endpointId: string
  userId: string
  channel: AlertChannel
  /** `seq` é BIGINT no banco; aqui e em qualquer JSON é SEMPRE string (BigInt não serializa em JSON). */
  seq: string
  status: DeliveryStatus
  attempts: number
  maxAttempts: number
  infraFailures: number
  nextAttemptAt: Date
  lastAttemptAt: Date | null
  attemptStartedAt: Date | null
  lastErrorCode: string | null
  lastHttpStatus: number | null
  claimToken: string | null
  claimedBy: string | null
  claimExpiresAt: Date | null
  sentAt: Date | null
  createdAt: Date
  updatedAt: Date
}

type Queryable = Pick<Prisma.TransactionClient, '$queryRaw'>

export const DEFAULT_MAX_ATTEMPTS = 6
export const DEFAULT_MAX_INFRA_FAILURES = 10
/** Códigos de erro são de um conjunto fechado (também validado por CHECK): nunca texto de provedor, URL ou token. */
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/

const assertCode = (code: string) => {
  if (!ERROR_CODE.test(code)) throw new Error('Invalid delivery error code')

  return code
}

/** Relógio do PostgreSQL em UTC (as colunas são `timestamp(3)` gravadas em UTC), ou o instante injetado por um teste. */
const nowSql = (now?: Date) => (now ? Prisma.sql`(${now}::timestamptz AT TIME ZONE 'UTC')` : Prisma.sql`(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`)
const atSql = (date: Date) => Prisma.sql`(${date}::timestamptz AT TIME ZONE 'UTC')`

type RawRow = Omit<DeliveryRow, 'seq'> & { seq: bigint | number | string }
const toRow = (row: RawRow): DeliveryRow => ({ ...row, seq: String(row.seq) })
const one = (rows: RawRow[]): DeliveryRow | null => (rows[0] ? toRow(rows[0]) : null)

// ----------------------------------------------------------------------------------------------------------------------
// Criação (dentro da transação do chamador: ou tudo é gravado, ou nada).
// ----------------------------------------------------------------------------------------------------------------------

export type NewDelivery = { alertId: string; endpointId: string; userId: string; channel: AlertChannel; maxAttempts?: number; skippedReason?: string }

/**
 * Cria a entrega de um alerta. As FKs compostas do banco recusam (23503) alerta de outro monitor, canal diferente do
 * alerta ou monitor de outro usuário. `skippedReason` cria a linha já como SKIPPED (canal não configurado).
 */
export const createDelivery = async (db: Queryable, input: NewDelivery): Promise<DeliveryRow> => {
  const skipped = input.skippedReason ? assertCode(input.skippedReason) : null
  const rows = await db.$queryRaw<RawRow[]>`
    INSERT INTO "AlertDelivery" ("id", "alertId", "endpointId", "userId", "channel", "status", "maxAttempts", "lastErrorCode", "nextAttemptAt", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${input.alertId}, ${input.endpointId}, ${input.userId}, ${input.channel}, ${skipped ? 'SKIPPED' : 'PENDING'}, ${input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS}, ${skipped}, ${nowSql()}, ${nowSql()}, ${nowSql()})
    RETURNING *`

  return toRow(rows[0])
}

export type CreatedAlertDelivery = { alertId: string; deliveryId: string; channel: AlertChannel; status: DeliveryStatus }

/**
 * Cria, na MESMA transação, o alerta (evento, como hoje) e uma entrega por canal. NÃO é usada pelo runner nesta etapa
 * (ARC-05): se o runner a chamasse enquanto o envio inline continua, o mesmo alerta seria entregue duas vezes. A ativação
 * troca as duas coisas JUNTAS (cria as entregas e remove o envio inline).
 */
export const createAlertWithDeliveries = async (tx: Prisma.TransactionClient, { endpointId, type, message }: AlertInput): Promise<CreatedAlertDelivery[]> => {
  const endpoint = await tx.endpoint.findUniqueOrThrow({ where: { id: endpointId }, select: { userId: true } })
  const configured = getConfiguredChannels()
  const channels: AlertChannel[] = configured.length > 0 ? configured : ['EMAIL']
  const created: CreatedAlertDelivery[] = []

  for (const channel of channels) {
    const alert = await tx.alert.create({ data: { endpointId, type, channel, message } })
    const delivery = await createDelivery(tx, {
      alertId: alert.id,
      endpointId,
      userId: endpoint.userId,
      channel,
      skippedReason: isChannelConfigured(channel) ? undefined : 'CHANNEL_NOT_CONFIGURED',
    })

    created.push({ alertId: alert.id, deliveryId: delivery.id, channel, status: delivery.status })
  }

  return created
}

// ----------------------------------------------------------------------------------------------------------------------
// Claim (reserva) e direito exclusivo de iniciar.
// ----------------------------------------------------------------------------------------------------------------------

export type ClaimOptions = { limit: number; claimedBy: string; leaseMs: number; now?: Date }

/**
 * Reserva até `limit` entregas devidas, em UMA instrução (transação curta, sem trabalho externo). `FOR UPDATE SKIP LOCKED`
 * impede que dois despachantes reservem a mesma linha, mas NÃO impõe cotas agregadas (ver docs/alert-delivery.md, ARC-04).
 * Monitores inativos (excluídos) não são reservados. Cada linha recebe um `claimToken` novo (fencing).
 */
export const claimDue = async (db: Queryable, { limit, claimedBy, leaseMs, now }: ClaimOptions): Promise<DeliveryRow[]> => {
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(leaseMs) || leaseMs < 1) throw new Error('Invalid claim options')

  const rows = await db.$queryRaw<RawRow[]>`
    WITH due AS (
      SELECT d."id" FROM "AlertDelivery" d JOIN "Endpoint" e ON e."id" = d."endpointId"
      WHERE d."status" = 'PENDING' AND d."nextAttemptAt" <= ${nowSql(now)} AND e."isActive"
      ORDER BY d."nextAttemptAt", d."seq" LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED)
    UPDATE "AlertDelivery" d SET "status" = 'PROCESSING', "claimToken" = gen_random_uuid()::text, "claimedBy" = ${claimedBy},
      "claimExpiresAt" = ${nowSql(now)} + (${leaseMs}::int * INTERVAL '1 millisecond'), "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    FROM due WHERE d."id" = due."id" RETURNING d.*`

  return rows.map(toRow)
}

/** O claim ainda é deste token, está em PROCESSING e dentro do lease? (leitura; a autorização real é beginAttempt) */
export const ownsClaim = async (db: Queryable, { id, claimToken, now }: { id: string; claimToken: string; now?: Date }): Promise<boolean> => {
  const rows = await db.$queryRaw<{ ok: number }[]>`SELECT 1 AS ok FROM "AlertDelivery" WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "claimExpiresAt" > ${nowSql(now)}`

  return rows.length === 1
}

/**
 * Adquire atomicamente o DIREITO DE INICIAR uma tentativa. Devolve a linha (e só então o chamador pode contatar o
 * provedor) ou `null` (token errado, claim expirado/recuperado, tentativa já iniciada por outro consumidor com o mesmo
 * token, ou tentativas esgotadas). Incrementa `attempts` (tentativa efetiva) no mesmo instante.
 */
export const beginAttempt = async (db: Queryable, { id, claimToken, now }: { id: string; claimToken: string; now?: Date }): Promise<DeliveryRow | null> =>
  one(await db.$queryRaw<RawRow[]>`
    UPDATE "AlertDelivery" SET "attemptStartedAt" = ${nowSql(now)}, "lastAttemptAt" = ${nowSql(now)}, "attempts" = "attempts" + 1, "updatedAt" = ${nowSql(now)}
    WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "attemptStartedAt" IS NULL
      AND "claimExpiresAt" > ${nowSql(now)} AND "attempts" < "maxAttempts"
      AND EXISTS (SELECT 1 FROM "Endpoint" e WHERE e."id" = "AlertDelivery"."endpointId" AND e."isActive")
    RETURNING *`)

// ----------------------------------------------------------------------------------------------------------------------
// Finalização protegida por CAS (token + PROCESSING + tentativa iniciada).
// ----------------------------------------------------------------------------------------------------------------------

/**
 * Provedor aceitou: SENT e espelho `Alert.sent/sentAt`, na MESMA transação. Não exige lease vigente: se o provedor
 * aceitou e o claim ainda não foi recuperado por ninguém, registrar o sucesso é o correto (evita reenviar). Depois da
 * recuperação o token deixou de existir e a confirmação tardia é recusada (devolve false).
 */
export const completeSent = async (client: Pick<PrismaClient, '$transaction'>, { id, claimToken, now }: { id: string; claimToken: string; now?: Date }): Promise<boolean> =>
  client.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ alertId: string }[]>`
      UPDATE "AlertDelivery" SET "status" = 'SENT', "sentAt" = ${nowSql(now)}, "lastErrorCode" = NULL, "lastHttpStatus" = NULL,
        "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
      WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "attemptStartedAt" IS NOT NULL
      RETURNING "alertId"`

    if (rows.length === 0) return false

    await tx.$executeRaw`UPDATE "Alert" SET "sent" = true, "sentAt" = ${nowSql(now)} WHERE "id" = ${rows[0].alertId}`

    return true
  })

export type FailureInfo = { errorCode: string; httpStatus?: number | null }

/** Falha transitória de uma tentativa iniciada: volta a PENDING em `retryAt`, ou FAILED se esgotou `maxAttempts`. */
export const completeRetry = async (db: Queryable, { id, claimToken, errorCode, httpStatus, retryAt, now }: { id: string; claimToken: string; retryAt: Date; now?: Date } & FailureInfo): Promise<DeliveryRow | null> =>
  one(await db.$queryRaw<RawRow[]>`
    UPDATE "AlertDelivery" SET "status" = CASE WHEN "attempts" >= "maxAttempts" THEN 'FAILED' ELSE 'PENDING' END,
      "nextAttemptAt" = CASE WHEN "attempts" >= "maxAttempts" THEN "nextAttemptAt" ELSE ${atSql(retryAt)} END,
      "lastErrorCode" = ${assertCode(errorCode)}, "lastHttpStatus" = ${httpStatus ?? null},
      "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "attemptStartedAt" IS NOT NULL
    RETURNING *`)

/** Falha permanente de uma tentativa iniciada: FAILED. */
export const completeFailed = async (db: Queryable, { id, claimToken, errorCode, httpStatus, now }: { id: string; claimToken: string; now?: Date } & FailureInfo): Promise<DeliveryRow | null> =>
  one(await db.$queryRaw<RawRow[]>`
    UPDATE "AlertDelivery" SET "status" = 'FAILED', "lastErrorCode" = ${assertCode(errorCode)}, "lastHttpStatus" = ${httpStatus ?? null},
      "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "attemptStartedAt" IS NOT NULL
    RETURNING *`)

/**
 * Canal NÃO configurado, descoberto ANTES de iniciar a tentativa (01C.12B-3.1): PROCESSING -> SKIPPED / NOT_CONFIGURED.
 * CAS: token vigente, PROCESSING, lease não vencido e NENHUMA tentativa iniciada. `attempts` não muda (nenhuma tentativa
 * efetiva), `Alert.sent` não é tocado. Monitor desativado não é SKIPPED (a exclusão cancela). Uma tentativa já iniciada nunca vira SKIPPED (o trigger também recusa). Devolve null se
 * o claim já não é nosso.
 */
export const completeSkipped = async (db: Queryable, { id, claimToken, now }: { id: string; claimToken: string; now?: Date }): Promise<DeliveryRow | null> =>
  one(await db.$queryRaw<RawRow[]>`
    UPDATE "AlertDelivery" SET "status" = 'SKIPPED', "lastErrorCode" = 'NOT_CONFIGURED', "lastHttpStatus" = NULL,
      "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "attemptStartedAt" IS NULL
      AND "claimExpiresAt" > ${nowSql(now)}
      AND EXISTS (SELECT 1 FROM "Endpoint" e WHERE e."id" = "AlertDelivery"."endpointId" AND e."isActive")
    RETURNING *`)

/**
 * Falha de INFRAESTRUTURA antes de iniciar (ex.: o enqueue falhou): devolve a reserva sem gastar tentativa efetiva.
 * `infraFailures` sobe e, ao chegar em `maxInfraFailures`, a entrega vira FAILED (INFRA_EXHAUSTED): sem retry infinito.
 * Recusa (null) se a tentativa já foi iniciada: depois do início o resultado é conhecido ou desconhecido, não "infra".
 */
export const releaseUnstarted = async (db: Queryable, { id, claimToken, errorCode, retryAt, maxInfraFailures = DEFAULT_MAX_INFRA_FAILURES, now }: { id: string; claimToken: string; errorCode: string; retryAt: Date; maxInfraFailures?: number; now?: Date }): Promise<DeliveryRow | null> =>
  one(await db.$queryRaw<RawRow[]>`
    UPDATE "AlertDelivery" SET "infraFailures" = "infraFailures" + 1,
      "status" = CASE WHEN "infraFailures" + 1 >= ${maxInfraFailures}::int THEN 'FAILED' ELSE 'PENDING' END,
      "lastErrorCode" = CASE WHEN "infraFailures" + 1 >= ${maxInfraFailures}::int THEN 'INFRA_EXHAUSTED' ELSE ${assertCode(errorCode)} END,
      "nextAttemptAt" = ${atSql(retryAt)}, "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    WHERE "id" = ${id} AND "claimToken" = ${claimToken} AND "status" = 'PROCESSING' AND "attemptStartedAt" IS NULL
    RETURNING *`)

// ----------------------------------------------------------------------------------------------------------------------
// Recuperação e cancelamento.
// ----------------------------------------------------------------------------------------------------------------------

export type RecoverResult = { unknownOutcome: number; unstarted: number; failed: number }

/**
 * Recupera claims vencidos (sem esperar ninguém; linhas travadas por outra transação são puladas):
 *  - COM tentativa iniciada: resultado desconhecido (a mensagem pode ter saído). A tentativa já está contada; volta a PENDING
 *    em `retryAt` com OUTCOME_UNKNOWN, ou FAILED se `attempts >= maxAttempts`.
 *  - SEM tentativa iniciada: falha de infraestrutura (`infraFailures + 1`, CLAIM_EXPIRED), com o mesmo teto de releaseUnstarted.
 */
export const recoverExpired = async (db: Queryable, { retryAt, maxInfraFailures = DEFAULT_MAX_INFRA_FAILURES, now }: { retryAt: Date; maxInfraFailures?: number; now?: Date }): Promise<RecoverResult> => {
  const unknown = await db.$queryRaw<{ status: string }[]>`
    WITH expired AS (SELECT "id" FROM "AlertDelivery" WHERE "status" = 'PROCESSING' AND "attemptStartedAt" IS NOT NULL AND "claimExpiresAt" <= ${nowSql(now)} FOR UPDATE SKIP LOCKED)
    UPDATE "AlertDelivery" d SET "status" = CASE WHEN d."attempts" >= d."maxAttempts" THEN 'FAILED' ELSE 'PENDING' END,
      "nextAttemptAt" = CASE WHEN d."attempts" >= d."maxAttempts" THEN d."nextAttemptAt" ELSE ${atSql(retryAt)} END,
      "lastErrorCode" = 'OUTCOME_UNKNOWN', "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    FROM expired WHERE d."id" = expired."id" RETURNING d."status"`
  const unstarted = await db.$queryRaw<{ status: string }[]>`
    WITH expired AS (SELECT "id" FROM "AlertDelivery" WHERE "status" = 'PROCESSING' AND "attemptStartedAt" IS NULL AND "claimExpiresAt" <= ${nowSql(now)} FOR UPDATE SKIP LOCKED)
    UPDATE "AlertDelivery" d SET "infraFailures" = d."infraFailures" + 1,
      "status" = CASE WHEN d."infraFailures" + 1 >= ${maxInfraFailures}::int THEN 'FAILED' ELSE 'PENDING' END,
      "lastErrorCode" = CASE WHEN d."infraFailures" + 1 >= ${maxInfraFailures}::int THEN 'INFRA_EXHAUSTED' ELSE 'CLAIM_EXPIRED' END,
      "nextAttemptAt" = ${atSql(retryAt)}, "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    FROM expired WHERE d."id" = expired."id" RETURNING d."status"`

  return {
    unknownOutcome: unknown.filter((row) => row.status === 'PENDING').length,
    unstarted: unstarted.filter((row) => row.status === 'PENDING').length,
    failed: [...unknown, ...unstarted].filter((row) => row.status === 'FAILED').length,
  }
}

/**
 * Cancela as entregas AINDA NÃO INICIADAS de um monitor (exclusão lógica): PENDING, e PROCESSING cujo claim ainda não
 * iniciou a tentativa (o direito de iniciar deixa de existir, pois beginAttempt exige PROCESSING). Entregas com tentativa
 * em andamento NÃO são tocadas: a chamada externa já pode ter ocorrido e não pode ser desfeita; elas terminam normalmente
 * (SENT/FAILED/retry; o claimDue não reserva monitor inativo). CANCELLED NÃO garante ausência de envio externo.
 * Entregas SENT permanecem SENT. Devolve quantas foram canceladas e quantas seguem em andamento.
 */
export const cancelUnstartedForEndpoint = async (db: Queryable, { endpointId, now }: { endpointId: string; now?: Date }): Promise<{ cancelled: number; inFlight: number }> => {
  const cancelled = await db.$queryRaw<{ id: string }[]>`
    UPDATE "AlertDelivery" SET "status" = 'CANCELLED', "lastErrorCode" = 'ENDPOINT_DELETED', "claimToken" = NULL, "claimedBy" = NULL, "claimExpiresAt" = NULL, "attemptStartedAt" = NULL, "updatedAt" = ${nowSql(now)}
    WHERE "endpointId" = ${endpointId} AND ("status" = 'PENDING' OR ("status" = 'PROCESSING' AND "attemptStartedAt" IS NULL))
    RETURNING "id"`
  const inFlight = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "endpointId" = ${endpointId} AND "status" = 'PROCESSING'`

  return { cancelled: cancelled.length, inFlight: Number(inFlight[0].n) }
}

/**
 * Identificador do job da fila `alert-deliveries` (ARC-01/ARC-10): `delivery-<deliveryId>-<claimToken>`. É estável POR RESERVA:
 * o mesmo claim enfileirado duas vezes vira um único job; um novo claim (token novo) é um job novo mesmo que `attempts` não
 * tenha mudado (claim expirado sem iniciar) e mesmo que o job antigo concluído ainda esteja retido no Redis. O BullMQ 5.78
 * recusa ':' em ids customizados, por isso hífens (uuid e token só têm hexadecimais e hífens).
 */
export const deliveryJobId = (deliveryId: string, claimToken: string): string => {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(deliveryId) || !/^[A-Za-z0-9-]{8,64}$/.test(claimToken)) throw new Error('Invalid delivery job identity')

  return `delivery-${deliveryId}-${claimToken}`
}

// ----------------------------------------------------------------------------------------------------------------------
// Capacidade global do claim e leitura para o worker (01C.12B-3).
// ----------------------------------------------------------------------------------------------------------------------

/** Chave do lock consultivo que serializa SÓ a fase curta de claim (nunca o envio). */
const CLAIM_LOCK_KEY = 'monitorae:alert-delivery:claim'

/**
 * Claim com LIMITE GLOBAL: numa transação curta, toma um lock consultivo de transação (serializa dispatchers de TODAS as
 * instâncias), conta as entregas em PROCESSING (reservadas ou em envio, em qualquer instância) e só reserva o que cabe em
 * `maxInFlight`. `FOR UPDATE SKIP LOCKED` sozinho não impõe teto agregado; o lock + contagem impõem. A transação não faz
 * nenhuma chamada externa. Não é cota por usuário/canal (12B-4).
 */
export const claimDueWithinCapacity = async (client: Pick<PrismaClient, '$transaction'>, options: ClaimOptions & { maxInFlight: number }): Promise<DeliveryRow[]> => {
  if (!Number.isInteger(options.maxInFlight) || options.maxInFlight < 1) throw new Error('Invalid claim options')

  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CLAIM_LOCK_KEY}))`

    const inFlight = Number((await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AlertDelivery" WHERE "status" = 'PROCESSING'`)[0].n)
    const room = Math.min(options.limit, options.maxInFlight - inFlight)

    return room > 0 ? claimDue(tx, { ...options, limit: room }) : []
  })
}

export type WorkerDelivery = { delivery: DeliveryRow; message: string; eventAt: Date; endpointActive: boolean; leaseRemainingMs: number | null }

/** Tudo de que o worker precisa para uma tentativa (a mensagem fica no banco; o job só leva ids). `leaseRemainingMs` usa o relógio do banco. */
export const loadDeliveryForWorker = async (db: Queryable, id: string, now?: Date): Promise<WorkerDelivery | null> => {
  const rows = await db.$queryRaw<(RawRow & { message: string; eventAt: Date; endpointActive: boolean; leaseRemainingMs: number | null })[]>`
    SELECT d.*, a."message" AS "message", a."createdAt" AS "eventAt", e."isActive" AS "endpointActive",
      (EXTRACT(EPOCH FROM (d."claimExpiresAt" - ${nowSql(now)})) * 1000)::float8 AS "leaseRemainingMs"
    FROM "AlertDelivery" d JOIN "Alert" a ON a."id" = d."alertId" JOIN "Endpoint" e ON e."id" = d."endpointId"
    WHERE d."id" = ${id}`
  const row = rows[0]

  if (!row) return null

  const { message, eventAt, endpointActive, leaseRemainingMs, ...rest } = row

  return { delivery: toRow(rest as RawRow), message, eventAt, endpointActive, leaseRemainingMs }
}
