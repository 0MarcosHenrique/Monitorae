/**
 * Cliente da API com sessão por cookie HttpOnly.
 *
 * - O navegador guarda o cookie de sessão; o JavaScript NUNCA o lê nem o armazena.
 * - O token CSRF fica apenas em memória, nunca em localStorage/sessionStorage.
 * - "Época": cada login/logout/expiração/troca de conta (nesta aba ou em outra) incrementa a época; respostas de
 *   requisições iniciadas antes da troca são descartadas (StaleSessionError) e não atualizam a tela.
 * - "Contexto": o servidor devolve um identificador derivado (HMAC) da sessão atual (login/registro/`GET /me`). Toda
 *   requisição privada (`/api/endpoints*`) o envia em `X-Auth-Context` e o servidor o EXIGE: ausente = 428, divergente
 *   (outra aba, logout, outro usuário) = 409, ambos antes de qualquer handler. O retry de CSRF reenvia o contexto
 *   ORIGINAL, então nunca executa sob outra conta.
 * - "Identidade": 'unresolved' (recarga/primeira carga: ainda não sabemos o contexto), 'resolved' ou 'stale' (outra aba
 *   mudou a autenticação ou o servidor recusou o contexto). Operações privadas ESPERAM `GET /me` (compartilhado por
 *   todos os consumidores) antes de sair; nunca se envia mutação com contexto nulo/desconhecido: sem sessão a
 *   chamada falha localmente com 401, sem rede. Uma mutação iniciada sob identidade obsoleta é cancelada, não reenviada.
 * - Transições explícitas (login, registro, logout): `runAuthTransition` as serializa entre as abas com Web Locks
 *   (`navigator.locks`), segurando o lock até a resposta ser processada e o estado local atualizado. Assim, a resposta
 *   (e o Set-Cookie dela) de uma transição antiga nunca chega depois do início de outra. Sem Web Locks só há
 *   serialização dentro da aba e NÃO há garantia de ordenação entre abas; o cliente revalida a identidade (GET /me)
 *   depois de cada transição, o que reduz mas não elimina a janela. Respostas passivas (401 de rotas privadas) nunca
 *   alteram o cookie: o servidor só emite Set-Cookie em login, registro e logout.
 * - Abas: BroadcastChannel avisa as outras abas que "algo mudou" (sem cookies, ids, tokens, senhas ou dados).
 *   Sem BroadcastChannel o comportamento continua seguro (409 do servidor + revalidação ao voltar à aba).
 */

export const authChangedEvent = 'monitorae:auth-changed'
export const sessionExpiredEvent = 'monitorae:session-expired'
export const endpointsChangedEvent = 'monitorae:endpoints-changed'
/** Pedido para o painel de conta revalidar a identidade no servidor (GET /me). */
export const authResyncEvent = 'monitorae:auth-resync'
/** O servidor recusou uma requisição iniciada sob outra sessão. */
export const sessionConflictEvent = 'monitorae:session-conflict'

const CSRF_ERROR = 'Invalid or missing CSRF token'
const CONTEXT_ERROR = 'Session context changed'
const CONTEXT_REQUIRED_ERROR = 'Session context required'
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const CHANNEL_NAME = 'monitorae-auth'
const CHANNEL_MESSAGE_TYPE = 'monitorae:auth-changed'

type ChannelLike = {
  postMessage: (message: unknown) => void
  addEventListener: (type: 'message', listener: (event: { data: unknown }) => void) => void
  close?: () => void
}

type EventsLike = {
  dispatchEvent: (event: Event) => boolean
}

export type ApiClientDeps = {
  baseUrl: string
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>
  events: EventsLike
  /** Devolve null quando BroadcastChannel não existe (o cliente segue funcionando, só sem sincronização imediata). */
  createChannel: (name: string) => ChannelLike | null
  /** Remove o token do modelo antigo (localStorage). Só remove; nunca lê nem grava. */
  removeLegacyToken: () => void
  randomId: () => string
  /** Web Locks (`navigator.locks`). null/ausente = sem exclusão mútua entre abas (ver runAuthTransition). */
  locks?: LocksLike | null
  /** Tempo máximo (ms) da tarefa de uma transição explícita (CSRF + requisição + leitura da resposta). Padrão 15 s. */
  transitionTimeoutMs?: number
  /** Tempo máximo (ms) da revalidação (GET /me) feita DENTRO do lock depois de uma falha. Padrão 5 s. */
  revalidateTimeoutMs?: number
  /** Tempo máximo (ms) de qualquer GET /me (compartilhado), para que nunca fique pendente. Padrão 8 s. */
  identityTimeoutMs?: number
  /** Tempo máximo (ms) esperando o lock de outra aba. Padrão 30 s. */
  lockAcquireTimeoutMs?: number
}

export type LocksLike = {
  request: <T>(
    name: string,
    options: { mode?: 'exclusive'; signal?: AbortSignal },
    callback: () => Promise<T>,
  ) => Promise<T>
}

/** A transição não pôde começar (lock ocupado por tempo demais). Nada foi enviado. */
export class AuthBusyError extends Error {
  constructor() {
    super('Another authentication change is still in progress')
    this.name = 'AuthBusyError'
  }
}

export const isAuthBusyError = (error: unknown): error is AuthBusyError => error instanceof AuthBusyError

const AUTH_LOCK_NAME = 'monitorae-auth-transition'

export class StaleSessionError extends Error {
  constructor(reason = 'the session changed while the request was in flight') {
    super(`Request discarded: ${reason}`)
    this.name = 'StaleSessionError'
  }
}

export const isStaleSessionError = (error: unknown): error is StaleSessionError => error instanceof StaleSessionError

export type IdentityState = 'unresolved' | 'resolved' | 'stale'

export type IdentityResult<TUser = unknown> = {
  /** Usuário atual segundo o servidor (null = sem sessão). */
  user: TUser | null
  contextId: string | null
  /** true quando esta consulta mudou a identidade que a aba acreditava ter (a UI deve recarregar). */
  changed: boolean
}

export const createApiClient = (deps: ApiClientDeps) => {
  const { baseUrl, fetchImpl, events } = deps

  let csrfToken: string | null = null
  let epoch = 0
  /** Contexto (derivado, não secreto) da sessão que esta aba acredita estar ativa. null = sem sessão. */
  let contextId: string | null = null
  let identity: IdentityState = 'unresolved'
  let knownUser: unknown = null
  let identityInflight: Promise<IdentityResult> | null = null
  const tabId = deps.randomId()
  const locks = deps.locks ?? null
  const transitionTimeoutMs = deps.transitionTimeoutMs ?? 15_000
  const lockAcquireTimeoutMs = deps.lockAcquireTimeoutMs ?? 30_000
  const revalidateTimeoutMs = deps.revalidateTimeoutMs ?? 5_000
  const identityTimeoutMs = deps.identityTimeoutMs ?? 8_000
  /** Fila local (sem Web Locks): serializa as transições desta aba, nunca entre abas. */
  let localTail: Promise<unknown> = Promise.resolve()

  deps.removeLegacyToken()

  const emit = (name: string) => {
    events.dispatchEvent(new Event(name))
  }

  const channel = deps.createChannel(CHANNEL_NAME)

  const emitEndpointsChanged = () => emit(endpointsChangedEvent)

  /** Época atual; muda a cada login, registro, logout, expiração ou troca de conta (aqui ou em outra aba). */
  const getSessionEpoch = () => epoch
  const getContextId = () => contextId

  const getIdentityState = () => identity

  /**
   * Aplica uma mudança de autenticação nesta aba: invalida token CSRF e respostas em voo e manda a UI limpar
   * os dados privados. `broadcast: true` só para mudanças originadas aqui; mudanças vindas de outra aba
   * (ou da revalidação) nunca são retransmitidas, o que evita laços entre abas.
   */
  const markAuthChanged = (nextContext: string | null, { broadcast = true, user }: { broadcast?: boolean; user?: unknown } = {}) => {
    epoch += 1
    csrfToken = null
    contextId = nextContext
    identity = 'resolved'
    knownUser = nextContext === null ? null : (user !== undefined ? user : null)
    emit(authChangedEvent)

    if (broadcast && channel) {
      try {
        // Só um aviso: nenhum cookie, id de sessão, contexto, token, senha ou dado privado.
        channel.postMessage({ type: CHANNEL_MESSAGE_TYPE, version: 1, sender: tabId })
      } catch {
        // canal fechado/indisponível: as outras abas se alinham pelo 409 do servidor e ao voltarem à aba
      }
    }
  }

  const handleRemoteMessage = (data: unknown) => {
    if (!data || typeof data !== 'object') {
      return
    }

    const message = data as { type?: unknown; version?: unknown; sender?: unknown }

    if (message.type !== CHANNEL_MESSAGE_TYPE || message.version !== 1 || typeof message.sender !== 'string' || message.sender === tabId) {
      return
    }

    // Outra aba mudou a autenticação. Mantém o contexto antigo (o servidor passa a recusá-lo com 409 até a
    // revalidação), marca a identidade como obsoleta (próxima operação privada revalida antes de sair), descarta
    // respostas em voo e token CSRF, limpa a tela e pede a revalidação de /me. Não retransmite.
    epoch += 1
    csrfToken = null

    if (identity === 'resolved') {
      identity = 'stale'
    }

    emit(authChangedEvent)
    emit(authResyncEvent)
  }

  channel?.addEventListener('message', (event) => handleRemoteMessage(event.data))

  /** `signal` (opcional) cancela a espera: dentro de uma transição ele é o orçamento de tempo da transição. */
  const loadCsrfToken = async (signal?: AbortSignal | null) => {
    const response = await fetchImpl(`${baseUrl}/api/auth/csrf`, { credentials: 'include', cache: 'no-store', ...(signal ? { signal } : {}) })
    const body = (await response.json()) as { success: boolean; data?: { csrfToken?: string } }
    const token = body.data?.csrfToken

    if (!response.ok || !body.success || !token) {
      throw new Error('Could not obtain a CSRF token')
    }

    csrfToken = token

    return token
  }

  const errorOf = async (response: Response, status: number) => {
    if (response.status !== status) {
      return null
    }

    try {
      return ((await response.clone().json()) as { error?: unknown }).error
    } catch {
      return null
    }
  }

  /**
   * GET /api/auth/me compartilhado (uma única requisição em voo para todos os consumidores). Se a época mudar durante a
   * consulta (login/logout aqui ou aviso de outra aba), a resposta pode ser de uma sessão antiga: consulta de novo.
   * Falha de rede/503 lança e deixa o estado como estava (a próxima operação tenta outra vez).
   */
  const ensureIdentity = <TUser = unknown>({ force = false }: { force?: boolean } = {}): Promise<IdentityResult<TUser>> => {
    if (!force && identity === 'resolved') {
      return Promise.resolve({ user: knownUser as TUser | null, contextId, changed: false })
    }

    if (identityInflight) {
      return identityInflight as Promise<IdentityResult<TUser>>
    }

    const run = async (): Promise<IdentityResult> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const startedAtEpoch = epoch
        // Nunca fica pendente: o GET /me é compartilhado (todos esperam por ele) e é usado dentro do lock de transições.
        const meController = new AbortController()
        const meTimer = setTimeout(() => meController.abort(), identityTimeoutMs)
        let response: Response
        let parsed: { success?: boolean; data?: { user?: unknown; contextId?: string | null } } | null = null

        try {
          response = await fetchImpl(`${baseUrl}/api/auth/me`, { credentials: 'include', cache: 'no-store', signal: meController.signal })

          if (response.ok) {
            parsed = (await response.json()) as typeof parsed
          }
        } finally {
          clearTimeout(meTimer)
        }

        let user: unknown = null
        let nextContext: string | null = null

        if (response.ok) {
          const body: { success?: boolean; data?: { user?: unknown; contextId?: string | null } } = parsed ?? {}

          if (!body.success || !body.data?.user || typeof body.data.contextId !== 'string') {
            throw new Error('Unexpected identity response')
          }

          user = body.data.user
          nextContext = body.data.contextId
        } else if (response.status !== 401) {
          throw new Error('Identity unavailable')
        }

        if (epoch !== startedAtEpoch) {
          continue
        }

        const wasUnresolved = identity === 'unresolved'
        const changed = !wasUnresolved && (nextContext !== contextId || (user as { id?: string } | null)?.id !== (knownUser as { id?: string } | null)?.id)

        contextId = nextContext
        knownUser = user
        identity = 'resolved'

        if (changed) {
          // Outra aba trocou de sessão/conta: invalida token CSRF e respostas em voo e manda a UI limpar o que mostrava.
          epoch += 1
          csrfToken = null
          emit(authChangedEvent)
        }

        return { user, contextId: nextContext, changed }
      }

      throw new Error('Identity changed repeatedly while being resolved')
    }

    const promise = run().finally(() => {
      identityInflight = null
    })
    identityInflight = promise

    return promise as Promise<IdentityResult<TUser>>
  }

  // login/register/csrf/me não carregam contexto: criam ou consultam a identidade.
  const carriesContext = (path: string) => !path.startsWith('/api/auth/') || path === '/api/auth/logout'

  const send = async (path: string, init: RequestInit, method: string, context: string | null) => {
    const headers = new Headers(init.headers)

    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }

    if (context) {
      headers.set('X-Auth-Context', context)
    }

    if (UNSAFE_METHODS.has(method)) {
      headers.set('X-CSRF-Token', csrfToken ?? (await loadCsrfToken(init.signal)))
    }

    return fetchImpl(`${baseUrl}${path}`, { ...init, method, headers, credentials: 'include', cache: 'no-store' })
  }

  const unauthorizedLocally = () =>
    new Response(JSON.stringify({ success: false, data: null, error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    })

  /**
   * fetch com credenciais, contexto de sessão, CSRF automático e descarte de respostas obsoletas.
   * Lança StaleSessionError quando a operação não deve (mais) valer: a sessão mudou durante a requisição,
   * o servidor recusou o contexto (409) ou o exigiu (428), a identidade mudou antes de uma mutação sair, ou o retry
   * de CSRF seria feito sob outra identidade.
   */
  const apiFetch = async (path: string, init: RequestInit = {}) => {
    const method = (init.method || 'GET').toUpperCase()
    const isPrivate = carriesContext(path) && path !== '/api/auth/logout'

    if (isPrivate) {
      // Nunca sai uma operação privada sem identidade resolvida.
      if (identity === 'unresolved') {
        await ensureIdentity()
      } else if (identity === 'stale') {
        const result = await ensureIdentity({ force: true })

        if (result.changed && UNSAFE_METHODS.has(method)) {
          emit(sessionConflictEvent)
          throw new StaleSessionError('the identity changed before the operation was sent')
        }
      }

      if (contextId === null) {
        // Sem sessão: nada a enviar (e nunca uma mutação sem contexto).
        return unauthorizedLocally()
      }
    }

    const startedAtEpoch = epoch
    // Contexto capturado DEPOIS da resolução e antes de enviar: o retry reenvia o mesmo, nunca o atual.
    const startedContext = carriesContext(path) ? contextId : null

    let response = await send(path, init, method, startedContext)

    // Uma única repetição, só para rejeição de CSRF (que acontece antes do handler: nada foi executado).
    if (UNSAFE_METHODS.has(method) && (await errorOf(response, 403)) === CSRF_ERROR) {
      if (epoch !== startedAtEpoch || (carriesContext(path) && contextId !== startedContext)) {
        throw new StaleSessionError('the identity changed before the CSRF retry')
      }

      csrfToken = null
      response = await send(path, init, method, startedContext)
    }

    if (epoch !== startedAtEpoch) {
      throw new StaleSessionError()
    }

    const contextError = (await errorOf(response, 409)) === CONTEXT_ERROR || (await errorOf(response, 428)) === CONTEXT_REQUIRED_ERROR

    if (contextError) {
      // Esta aba estava desatualizada em relação ao navegador: nada foi executado. Revalida e pede nova ação.
      if (identity === 'resolved') {
        identity = 'stale'
      }

      emit(sessionConflictEvent)
      emit(authResyncEvent)
      throw new StaleSessionError('the server rejected the session context')
    }

    if (response.status === 401 && contextId !== null && carriesContext(path) && path !== '/api/auth/logout') {
      // Sessão expirou/foi revogada no servidor: a UI volta ao estado deslogado (sem laço de recarga).
      contextId = null
      knownUser = null
      emit(sessionExpiredEvent)
    }

    return response
  }

  /** true quando as transições são exclusivas entre abas (Web Locks disponíveis). */
  const hasCrossTabLock = () => locks !== null

  /**
   * Executa uma transição explícita de autenticação (login, registro, logout) em exclusão mútua. `task` recebe um
   * `signal` que aborta ao fim de `transitionTimeoutMs`: deve repassá-lo a apiFetch (que o aplica também ao pedido de
   * token CSRF) e fazer TODO o processamento da resposta (inclusive atualizar o estado local e chamar markAuthChanged)
   * dentro dela, pois o lock só é solto depois.
   * Orçamento de tempo com o lock: no máximo `transitionTimeoutMs` (tarefa) + `revalidateTimeoutMs` (revalidação), 20 s
   * por padrão; toda operação de rede dentro do lock é limitada por um deles. Não há outra espera pendente no lock.
   * Tempo esgotado na espera = AuthBusyError (nada foi enviado). Tempo esgotado na requisição = a tarefa falha (abort)
   * e o lock é liberado. ABORTAR NÃO CANCELA O SERVIDOR: a operação pode ter sido (ou ainda vir a ser) executada, então
   * o resultado é indeterminado e a identidade é revalidada (GET /me), sem repetir nada automaticamente.
   * Sem Web Locks: serializa só dentro desta aba; entre abas não há garantia de ordem.
   */
  const runAuthTransition = async <T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const execute = async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), transitionTimeoutMs)

      try {
        return await task(controller.signal)
      } finally {
        clearTimeout(timer)
      }
    }

    const revalidate = async () => {
      // O navegador é a fonte da verdade (cookie); alinha o estado local sem depender do resultado da tarefa.
      // Limitada no tempo: o lock nunca fica preso por um GET /me pendente (o GET tem ainda o próprio timeout).
      let timer: ReturnType<typeof setTimeout> | undefined

      try {
        await Promise.race([
          ensureIdentity({ force: true }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('identity revalidation timed out')), revalidateTimeoutMs)
          }),
        ])
      } catch {
        // sem rede/503/tempo esgotado: o estado fica como estava; operações privadas revalidam antes de sair
      } finally {
        clearTimeout(timer)
        // Mesmo sem resposta, pede ao painel de conta que adote o que o navegador tem (ex.: o login chegou ao servidor mas a
        // resposta se perdeu). Acontece FORA do caminho crítico: o painel consulta /me (limitado) sem segurar o lock.
        emit(authResyncEvent)
      }
    }

    const guarded = async () => {
      let failed = false

      try {
        return await execute()
      } catch (error) {
        failed = true
        throw error
      } finally {
        if (failed) {
          await revalidate()
        }
      }
    }

    if (locks) {
      const acquire = new AbortController()
      const timer = setTimeout(() => acquire.abort(), lockAcquireTimeoutMs)

      try {
        return await locks.request(AUTH_LOCK_NAME, { mode: 'exclusive', signal: acquire.signal }, () => {
          clearTimeout(timer)
          return guarded()
        })
      } catch (error) {
        if (acquire.signal.aborted && (error as { name?: string })?.name === 'AbortError') {
          throw new AuthBusyError()
        }

        throw error
      } finally {
        clearTimeout(timer)
      }
    }

    const previous = localTail
    const current = previous.catch(() => undefined).then(guarded)
    localTail = current.catch(() => undefined)

    return current
  }

  return {
    runAuthTransition,
    hasCrossTabLock,
    apiFetch,
    emitEndpointsChanged,
    getSessionEpoch,
    getContextId,
    getIdentityState,
    ensureIdentity,
    markAuthChanged,
    close: () => channel?.close?.(),
  }
}

const hasWindow = typeof window !== 'undefined'

const browserClient = createApiClient({
  baseUrl: process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:3001',
  fetchImpl: (input, init) => fetch(input, init),
  events: hasWindow ? window : { dispatchEvent: () => true },
  createChannel: (name) => {
    if (!hasWindow || typeof BroadcastChannel === 'undefined') {
      return null
    }

    try {
      return new BroadcastChannel(name)
    } catch {
      return null
    }
  },
  removeLegacyToken: () => {
    if (!hasWindow) {
      return
    }

    try {
      window.localStorage.removeItem('monitorae.authToken')
    } catch {
      // armazenamento indisponível: nada a limpar
    }
  },
  locks: hasWindow && typeof navigator !== 'undefined' && navigator.locks ? (navigator.locks as unknown as LocksLike) : null,
  randomId: () => Math.random().toString(36).slice(2) + Date.now().toString(36),
})

export const apiFetch = browserClient.apiFetch
export const runAuthTransition = browserClient.runAuthTransition
export const hasCrossTabLock = browserClient.hasCrossTabLock
export const emitEndpointsChanged = browserClient.emitEndpointsChanged
export const getSessionEpoch = browserClient.getSessionEpoch
export const getContextId = browserClient.getContextId
export const getIdentityState = browserClient.getIdentityState
export const ensureIdentity = browserClient.ensureIdentity
export const markAuthChanged = browserClient.markAuthChanged
