import { createHash, randomBytes } from 'node:crypto'
import { ReplyError, type Redis } from 'ioredis'

/**
 * Sessões opacas armazenadas no Redis.
 *
 * - O identificador tem 256 bits (crypto.randomBytes) e só existe no cookie do navegador.
 * - O Redis guarda apenas o SHA-256 do identificador (uma cópia do Redis não permite usar sessões)
 *   e o mínimo de metadados: userId, criação e expiração.
 * - A expiração é ABSOLUTA: o TTL é definido na criação e nunca renovado.
 * - Qualquer falha de Redis lança SessionStoreUnavailableError (falha fechada: nunca autoriza).
 */

export const SESSION_KEY_PREFIX = 'monitorae:session:'
// Marcador de substituição (curta duração): torna a troca de uma sessão anterior idempotente e
// impede que duas trocas da MESMA sessão anterior produzam duas sessões novas válidas.
export const REPLACEMENT_GUARD_PREFIX = 'monitorae:session-replaced:'
export const REPLACEMENT_GUARD_TTL_SECONDS = 120

// 32 bytes em base64url = 43 caracteres. Rejeita lixo antes de tocar no Redis.
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/

export type SessionData = {
  userId: string
  createdAt: number
  expiresAt: number
}

export type SessionFailureReason =
  | 'transport' // falha de conexão/timeout em operação simples
  | 'rejected' // Redis recusou o script/comando antes de qualquer efeito
  | 'not_applied' // erro de transporte e a verificação provou que nada foi aplicado
  | 'set_failed' // não foi possível gravar a sessão nova (nada mudou)
  | 'guard_failed_compensated' // marcador recusado; sessão nova desfeita
  | 'revoke_failed_compensated' // remoção da anterior recusada; sessão nova desfeita, anterior preservada
  | 'compensation_failed' // a desfazer falhou: pode restar uma chave nova inalcançável
  | 'inconsistent' // verificação encontrou estado que não prova substituição completa
  | 'unverified' // erro de transporte e a verificação também falhou: resultado indeterminado
  | 'previous_invalid' // chave da sessão anterior com tipo inesperado
  | 'replay_revoked' // reenvio de uma tentativa cuja sessão nova já não existe (revogada): nunca é recriada
  | 'replay_incomplete' // reenvio com a sessão anterior ainda presente: a tentativa é desfeita, não é sucesso
  | 'state_inconsistent' // chave nova com conteúdo que não é desta tentativa: nada é tocado

export class SessionStoreUnavailableError extends Error {
  readonly reason: SessionFailureReason

  constructor(reason: SessionFailureReason = 'transport') {
    super('Session store unavailable')
    this.name = 'SessionStoreUnavailableError'
    this.reason = reason
  }
}

/** Outra troca da mesma sessão anterior já foi concluída: o chamador deve pedir nova tentativa. */
export class SessionReplacementConflictError extends Error {
  constructor() {
    super('Session replacement conflict')
    this.name = 'SessionReplacementConflictError'
  }
}

/**
 * Troca atômica de sessão (executa dentro do Redis, sem intercalação com outros comandos).
 *
 * IMPORTANTE: scripts Lua NÃO têm rollback. Cada comando usa redis.pcall e o resultado é conferido; se um passo
 * falhar depois de outro já ter gravado, o script DESFAZ explicitamente o que gravou e confirma que desfez.
 * Se nem desfazer for possível, devolve ERR_COMP (nunca mascarado como sucesso).
 *
 * KEYS[1] sessão nova | KEYS[2] sessão anterior | KEYS[3] marcador de substituição da anterior
 * ARGV[1] payload JSON | ARGV[2] TTL da sessão | ARGV[3] sha256 da sessão nova | ARGV[4] TTL do marcador
 *
 * O MARCADOR APENAS IDENTIFICA A TENTATIVA; não é prova de sucesso. Um reenvio (marcador == hash desta tentativa)
 * só devolve OK se, NA MESMA execução atômica, a sessão nova tem exatamente o payload desta tentativa E a anterior
 * não existe mais. Qualquer outro estado é falha explícita:
 *   nova ausente + anterior ausente   -> ERR_REPLAY_GONE (revogada; nunca é recriada)
 *   anterior ainda presente           -> ERR_REPLAY_INCOMPLETE (desfaz o que é comprovadamente desta tentativa)
 *   nova com payload divergente       -> ERR_REPLAY_INCONSISTENT (nada é tocado)
 * A sessão nova só é removida se o seu conteúdo for EXATAMENTE o payload desta tentativa.
 *
 * Retornos: OK | OK_NO_PREVIOUS | CONFLICT | ERR_PREVIOUS_TYPE | ERR_EXISTS | ERR_SET | ERR_GUARD |
 *           ERR_GUARD_COMPENSATED | ERR_DEL_COMPENSATED | ERR_COMP | ERR_INCONSISTENT |
 *           ERR_REPLAY_GONE | ERR_REPLAY_INCOMPLETE | ERR_REPLAY_INCONSISTENT | ERR_REPLAY_READ
 */
export const REPLACE_SESSION_SCRIPT = `
local newKey, prevKey, guardKey = KEYS[1], KEYS[2], KEYS[3]
local payload, ttl, newHash, guardTtl = ARGV[1], tonumber(ARGV[2]), ARGV[3], tonumber(ARGV[4])

local function failed(r)
  return type(r) == 'table' and r.err ~= nil
end

-- Remove a chave e CONFIRMA (UNLINK, depois DEL, depois marca inerte vazia de 1 ms).
local function undo(key)
  local r = redis.pcall('UNLINK', key)
  if failed(r) then r = redis.pcall('DEL', key) end
  if failed(r) then r = redis.pcall('SET', key, '', 'PX', 1) end
  local v = redis.pcall('GET', key)
  if failed(v) then return false end
  return v == false or v == ''
end

-- Desfaz a sessão nova SÓ se o conteúdo for exatamente o payload desta tentativa.
-- 'gone' (ausente/inerte ou removida e confirmada) | 'foreign' (conteúdo de outra origem: não toca) | 'failed'
local function undoNew()
  local cur = redis.pcall('GET', newKey)
  if failed(cur) then return 'failed' end
  if cur == false or cur == '' then return 'gone' end
  if cur ~= payload then return 'foreign' end
  if undo(newKey) then return 'gone' end
  return 'failed'
end

-- Remove o marcador SÓ se ele identifica esta tentativa.
local function undoMarker()
  local cur = redis.pcall('GET', guardKey)
  if failed(cur) then return false end
  if cur ~= newHash then return true end
  return undo(guardKey)
end

local function compensate(okStatus)
  local n = undoNew()
  undoMarker()
  if n == 'gone' then return okStatus end
  if n == 'foreign' then return 'ERR_INCONSISTENT' end
  return 'ERR_COMP'
end

local guard = redis.pcall('GET', guardKey)
if failed(guard) then return 'ERR_GUARD' end

if guard == newHash then
  -- Reenvio da mesma tentativa: o veredito vem do estado REAL, nunca do marcador.
  local cur = redis.pcall('GET', newKey)
  local prevState = redis.pcall('TYPE', prevKey)
  if failed(cur) or failed(prevState) then return 'ERR_REPLAY_READ' end
  if type(prevState) == 'table' then prevState = prevState.ok end
  local newMissing = (cur == false or cur == '')
  if not newMissing and cur ~= payload then return 'ERR_REPLAY_INCONSISTENT' end
  if prevState == 'none' then
    if newMissing then return 'ERR_REPLAY_GONE' end
    return 'OK'
  end
  return compensate('ERR_REPLAY_INCOMPLETE')
end

local prevType = redis.pcall('TYPE', prevKey)
if failed(prevType) then return 'ERR_PREVIOUS_TYPE' end
if type(prevType) == 'table' then prevType = prevType.ok end
if prevType ~= 'none' and prevType ~= 'string' then return 'ERR_PREVIOUS_TYPE' end
if prevType == 'none' and guard ~= false and guard ~= '' then return 'CONFLICT' end

local set = redis.pcall('SET', newKey, payload, 'EX', ttl, 'NX')
if failed(set) then return 'ERR_SET' end
if not set then return 'ERR_EXISTS' end

local g = redis.pcall('SET', guardKey, newHash, 'EX', guardTtl)
if failed(g) then return compensate('ERR_GUARD_COMPENSATED') end

if prevType == 'string' then
  local d = redis.pcall('DEL', prevKey)
  if failed(d) then return compensate('ERR_DEL_COMPENSATED') end
  return 'OK'
end

return 'OK_NO_PREVIOUS'
`

type ReplaceSessionCommand = {
  replaceSession(
    newKey: string,
    previousKey: string,
    guardKey: string,
    payload: string,
    ttlSeconds: number,
    newHash: string,
    guardTtlSeconds: number,
  ): Promise<unknown>
}

export type SessionRedis = Pick<Redis, 'set' | 'get' | 'del' | 'unlink' | 'mget'> & ReplaceSessionCommand

/** Registra o script de troca no cliente (ioredis usa EVALSHA e recai em EVAL se necessário). */
export const withSessionScripts = (redis: Redis, script: string = REPLACE_SESSION_SCRIPT): SessionRedis => {
  redis.defineCommand('replaceSession', { numberOfKeys: 3, lua: script })
  return redis as unknown as SessionRedis
}

// Recusas definitivas: o Redis respondeu antes de executar qualquer coisa.
const DEFINITIVE_REJECTION = /^(NOPERM|NOAUTH|WRONGPASS|BUSY|LOADING|READONLY|OOM|MISCONF|NOSCRIPT|EXECABORT)\b/

const isDefinitiveRejection = (error: unknown) => {
  return error instanceof ReplyError && DEFINITIVE_REJECTION.test((error as Error).message)
}

export type ReplacementEvidence = {
  newRaw: string | null
  previousRaw: string | null
  guardRaw: string | null
}

export type ReplacementExpectation = {
  /** Payload EXATO (JSON) que esta tentativa grava: userId, createdAt e expiresAt incluídos. */
  payload: string
  newHash: string
  /** false quando não havia sessão anterior bem formada (não existe marcador nem anterior a conferir). */
  expectPrevious: boolean
}

export type ReplacementVerdict = 'confirmed' | 'not-applied' | 'inconsistent'

const parseRecord = (raw: string | null): SessionData | null => {
  if (!raw) {
    return null
  }

  try {
    const data = JSON.parse(raw) as Partial<SessionData>

    if (typeof data.userId !== 'string' || typeof data.createdAt !== 'number' || typeof data.expiresAt !== 'number') {
      return null
    }

    return { userId: data.userId, createdAt: data.createdAt, expiresAt: data.expiresAt }
  } catch {
    return null
  }
}

/**
 * Decide, depois de um erro de transporte, se a troca foi concluída. A mera existência da chave nova NÃO basta:
 * é preciso que (a) o registro seja o esperado, (b) a anterior tenha sumido e (c) o marcador desta tentativa exista
 * (ele é gravado pelo script entre a criação e a remoção, então prova que o script chegou ao fim).
 */
export const classifyReplacement = (
  evidence: ReplacementEvidence,
  expected: ReplacementExpectation,
): ReplacementVerdict => {
  const record = parseRecord(evidence.newRaw)

  if (!record) {
    return evidence.newRaw ? 'inconsistent' : 'not-applied'
  }

  // Igualdade exata do conteúdo gravado (inclui expiresAt): qualquer divergência é estado inconsistente.
  if (evidence.newRaw !== expected.payload) {
    return 'inconsistent'
  }

  if (!expected.expectPrevious) {
    return 'confirmed'
  }

  const previousGone = !evidence.previousRaw
  const guardMatches = evidence.guardRaw === expected.newHash

  return previousGone && guardMatches ? 'confirmed' : 'inconsistent'
}

type SessionStoreOptions = {
  redis: SessionRedis
  ttlSeconds: number
  /** Relógio injetável (ms), apenas para testes. */
  now?: () => number
  /** Recebe avisos de operação (ex.: compensação). Nunca recebe ids, hashes ou cookies. */
  onWarning?: (event: string, details: Record<string, unknown>) => void
  /** Esperas (ms) antes de cada tentativa de verificação após erro de transporte. Padrão: imediata, 150, 400. */
  verifyDelaysMs?: number[]
}

export const hashSessionId = (sessionId: string) => createHash('sha256').update(sessionId).digest('hex')

export const isWellFormedSessionId = (value: unknown): value is string => {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value)
}

export const createSessionStore = ({ redis, ttlSeconds, now = Date.now, onWarning, verifyDelaysMs = [0, 150, 400] }: SessionStoreOptions) => {
  const keyFor = (sessionId: string) => `${SESSION_KEY_PREFIX}${hashSessionId(sessionId)}`
  const guardFor = (sessionId: string) => `${REPLACEMENT_GUARD_PREFIX}${hashSessionId(sessionId)}`

  const create = async (userId: string) => {
    const sessionId = randomBytes(32).toString('base64url')
    const createdAt = now()
    const data: SessionData = { userId, createdAt, expiresAt: createdAt + ttlSeconds * 1000 }

    try {
      await redis.set(keyFor(sessionId), JSON.stringify(data), 'EX', ttlSeconds)
    } catch {
      throw new SessionStoreUnavailableError()
    }

    return { sessionId, expiresAt: data.expiresAt }
  }

  // Remoção de melhor esforço da chave nova, SÓ se o conteúdo for exatamente o desta tentativa. Uma chave com outro
  // conteúdo (inconsistente ou de outra operação) nunca é apagada. O id é aleatório de 256 bits e só esta tentativa o
  // conhece, então não há outro escritor legítimo entre o GET e o UNLINK (o único é o reenvio da própria tentativa,
  // que grava o mesmo payload). Nunca lança.
  const discardOwned = async (key: string, payload: string) => {
    try {
      if ((await redis.get(key)) === payload) {
        await redis.unlink(key)
      }
    } catch {
      // melhor esforço: a chave é inalcançável (ninguém conhece o id) e expira no TTL
    }
  }

  /**
   * Abre uma sessão nova e descarta a sessão anterior DESTE navegador, em uma operação Lua (atômica no Redis).
   *
   * Garantias reais (e limites):
   * - Lua não faz rollback. O script confere cada resultado e desfaz explicitamente o que gravou; falha ao desfazer
   *   é reportada (reason 'compensation_failed'), nunca mascarada.
   * - Duas trocas concorrentes da MESMA sessão anterior: a primeira vence; a segunda recebe conflito
   *   (SessionReplacementConflictError) graças ao marcador. Sessões de outros dispositivos nunca são tocadas.
   * - O chamador só deve emitir cookie quando esta função retorna: sucesso é devolvido apenas com confirmação
   *   (resposta do script ou verificação posterior que prove a troca completa).
   * - Erro de transporte (timeout/queda) é ambíguo: o comando pode ter executado. Verificamos o estado (nova + anterior
   *   + marcador). Se a verificação também falhar, o resultado é indeterminado: 503 sem cookie. Limite: um comando
   *   ainda na fila do servidor pode ser aplicado depois; o efeito é uma sessão inalcançável e a anterior encerrada
   *   (disponibilidade, nunca acesso indevido).
   */
  const replace = async (userId: string, previousSessionId: unknown) => {
    const sessionId = randomBytes(32).toString('base64url')
    const createdAt = now()
    const data: SessionData = { userId, createdAt, expiresAt: createdAt + ttlSeconds * 1000 }
    const payload = JSON.stringify(data)
    const newKey = keyFor(sessionId)
    const result = { sessionId, expiresAt: data.expiresAt }

    if (!isWellFormedSessionId(previousSessionId)) {
      try {
        await redis.set(newKey, payload, 'EX', ttlSeconds)
        return result
      } catch (error) {
        const verdict = await verify(newKey, null, null, { payload, newHash: hashSessionId(sessionId), expectPrevious: false })

        if (verdict === 'confirmed') {
          return result
        }

        if (verdict === 'inconsistent') {
          await discardOwned(newKey, payload)
        }

        throw new SessionStoreUnavailableError(verdict === 'not-applied' ? 'not_applied' : verdict === 'unverified' ? 'unverified' : 'inconsistent')
      }
    }

    const newHash = hashSessionId(sessionId)
    const previousKey = keyFor(previousSessionId)
    const guardKey = guardFor(previousSessionId)
    let status: unknown

    try {
      status = await redis.replaceSession(newKey, previousKey, guardKey, payload, ttlSeconds, newHash, REPLACEMENT_GUARD_TTL_SECONDS)
    } catch (error) {
      if (isDefinitiveRejection(error)) {
        throw new SessionStoreUnavailableError('rejected')
      }

      const verdict = await verify(newKey, previousKey, guardKey, { payload, newHash, expectPrevious: true })

      if (verdict === 'confirmed') {
        return result
      }

      if (verdict === 'inconsistent') {
        await discardOwned(newKey, payload)
      }

      throw new SessionStoreUnavailableError(verdict === 'not-applied' ? 'not_applied' : verdict === 'unverified' ? 'unverified' : 'inconsistent')
    }

    switch (status) {
      case 'OK':
      case 'OK_NO_PREVIOUS':
        return result
      case 'CONFLICT':
        throw new SessionReplacementConflictError()
      case 'ERR_SET':
      case 'ERR_EXISTS':
        throw new SessionStoreUnavailableError('set_failed')
      case 'ERR_PREVIOUS_TYPE':
        throw new SessionStoreUnavailableError('previous_invalid')
      case 'ERR_GUARD':
      case 'ERR_GUARD_COMPENSATED':
        throw new SessionStoreUnavailableError('guard_failed_compensated')
      case 'ERR_DEL_COMPENSATED':
        throw new SessionStoreUnavailableError('revoke_failed_compensated')
      case 'ERR_COMP':
        onWarning?.('session_compensation_failed', {})
        await discardOwned(newKey, payload)
        throw new SessionStoreUnavailableError('compensation_failed')
      case 'ERR_REPLAY_GONE':
        throw new SessionStoreUnavailableError('replay_revoked')
      case 'ERR_REPLAY_INCOMPLETE':
        onWarning?.('session_replay_incomplete', {})
        throw new SessionStoreUnavailableError('replay_incomplete')
      case 'ERR_INCONSISTENT':
      case 'ERR_REPLAY_INCONSISTENT':
        onWarning?.('session_state_inconsistent', {})
        throw new SessionStoreUnavailableError('state_inconsistent')
      case 'ERR_REPLAY_READ':
      default:
        throw new SessionStoreUnavailableError('rejected')
    }
  }

  // Releitura do estado após erro de transporte. A conexão pode estar reconectando: tenta algumas vezes antes de
  // desistir (resultado 'unverified' = indeterminado, tratado como falha).
  const verify = async (
    newKey: string,
    previousKey: string | null,
    guardKey: string | null,
    expected: ReplacementExpectation,
  ): Promise<ReplacementVerdict | 'unverified'> => {
    const keys = previousKey && guardKey ? [newKey, previousKey, guardKey] : [newKey]

    for (const delay of verifyDelaysMs) {
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay))
      }

      try {
        const values = await redis.mget(...keys)

        return classifyReplacement(
          { newRaw: values[0] ?? null, previousRaw: values[1] ?? null, guardRaw: values[2] ?? null },
          expected,
        )
      } catch {
        // tenta de novo
      }
    }

    return 'unverified'
  }

  // Devolve null para sessão inexistente, expirada, revogada ou corrompida.
  const get = async (sessionId: unknown): Promise<SessionData | null> => {
    if (!isWellFormedSessionId(sessionId)) {
      return null
    }

    let raw: string | null

    try {
      raw = await redis.get(keyFor(sessionId))
    } catch {
      throw new SessionStoreUnavailableError()
    }

    if (!raw) {
      return null
    }

    try {
      const data = JSON.parse(raw) as Partial<SessionData>

      if (
        typeof data.userId !== 'string' ||
        !data.userId ||
        typeof data.createdAt !== 'number' ||
        typeof data.expiresAt !== 'number' ||
        data.expiresAt <= now()
      ) {
        return null
      }

      return { userId: data.userId, createdAt: data.createdAt, expiresAt: data.expiresAt }
    } catch {
      return null
    }
  }

  const revoke = async (sessionId: unknown): Promise<void> => {
    if (!isWellFormedSessionId(sessionId)) {
      return
    }

    try {
      await redis.del(keyFor(sessionId))
    } catch {
      throw new SessionStoreUnavailableError()
    }
  }

  return { create, replace, get, revoke }
}

export type SessionStore = ReturnType<typeof createSessionStore>
