/**
 * Cliente da API com sessão por cookie HttpOnly.
 *
 * - O navegador guarda o cookie de sessão; o JavaScript NUNCA o lê nem o armazena.
 * - O token CSRF fica apenas em memória, nunca em localStorage/sessionStorage.
 * - "Época": cada login/logout/expiração/troca de conta (nesta aba ou em outra) incrementa a época; respostas de
 *   requisições iniciadas antes da troca são descartadas (StaleSessionError) e não atualizam a tela.
 * - "Contexto": o servidor devolve um identificador derivado (HMAC) da sessão atual. Toda requisição autenticada o
 *   envia em `X-Auth-Context`; se a sessão mudou (outra aba, logout, outro usuário) o servidor responde 409 antes de
 *   executar qualquer handler. O retry de CSRF reenvia o contexto ORIGINAL, então nunca executa sob outra conta.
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
}

export class StaleSessionError extends Error {
  constructor(reason = 'the session changed while the request was in flight') {
    super(`Request discarded: ${reason}`)
    this.name = 'StaleSessionError'
  }
}

export const isStaleSessionError = (error: unknown): error is StaleSessionError => error instanceof StaleSessionError

export const createApiClient = (deps: ApiClientDeps) => {
  const { baseUrl, fetchImpl, events } = deps

  let csrfToken: string | null = null
  let epoch = 0
  /** Contexto (derivado, não secreto) da sessão que esta aba acredita estar ativa. null = sem sessão. */
  let contextId: string | null = null
  const tabId = deps.randomId()

  deps.removeLegacyToken()

  const emit = (name: string) => {
    events.dispatchEvent(new Event(name))
  }

  const channel = deps.createChannel(CHANNEL_NAME)

  const emitEndpointsChanged = () => emit(endpointsChangedEvent)

  /** Época atual; muda a cada login, registro, logout, expiração ou troca de conta (aqui ou em outra aba). */
  const getSessionEpoch = () => epoch
  const getContextId = () => contextId

  /** Confirma o contexto informado pelo servidor sem reiniciar a tela (ex.: GET /me na carga inicial). */
  const setContext = (next: string | null) => {
    contextId = next
  }

  /**
   * Aplica uma mudança de autenticação nesta aba: invalida token CSRF e respostas em voo e manda a UI limpar
   * os dados privados. `broadcast: true` só para mudanças originadas aqui; mudanças vindas de outra aba
   * (ou da revalidação) nunca são retransmitidas, o que evita laços entre abas.
   */
  const markAuthChanged = (nextContext: string | null, { broadcast = true }: { broadcast?: boolean } = {}) => {
    epoch += 1
    csrfToken = null
    contextId = nextContext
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
    // revalidação), descarta respostas em voo e token CSRF, limpa a tela e pede a revalidação de /me.
    // Não retransmite.
    epoch += 1
    csrfToken = null
    emit(authChangedEvent)
    emit(authResyncEvent)
  }

  channel?.addEventListener('message', (event) => handleRemoteMessage(event.data))

  const loadCsrfToken = async () => {
    const response = await fetchImpl(`${baseUrl}/api/auth/csrf`, { credentials: 'include', cache: 'no-store' })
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
      headers.set('X-CSRF-Token', csrfToken ?? (await loadCsrfToken()))
    }

    return fetchImpl(`${baseUrl}${path}`, { ...init, method, headers, credentials: 'include', cache: 'no-store' })
  }

  /**
   * fetch com credenciais, contexto de sessão, CSRF automático e descarte de respostas obsoletas.
   * Lança StaleSessionError quando a operação não deve (mais) valer: a sessão mudou durante a requisição,
   * o servidor recusou o contexto, ou o retry de CSRF seria feito sob outra identidade.
   */
  const apiFetch = async (path: string, init: RequestInit = {}) => {
    const startedAtEpoch = epoch
    const method = (init.method || 'GET').toUpperCase()
    // Contexto capturado no INÍCIO: o retry reenvia o mesmo, nunca o atual.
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

    if ((await errorOf(response, 409)) === CONTEXT_ERROR) {
      // Esta aba estava desatualizada em relação ao navegador: nada foi executado. Revalida e pede nova ação.
      emit(sessionConflictEvent)
      emit(authResyncEvent)
      throw new StaleSessionError('the server rejected the session context')
    }

    if (response.status === 401 && contextId !== null && carriesContext(path) && path !== '/api/auth/logout') {
      // Sessão expirou/foi revogada no servidor: a UI volta ao estado deslogado (sem laço de recarga).
      contextId = null
      emit(sessionExpiredEvent)
    }

    return response
  }

  return {
    apiFetch,
    emitEndpointsChanged,
    getSessionEpoch,
    getContextId,
    setContext,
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
  randomId: () => Math.random().toString(36).slice(2) + Date.now().toString(36),
})

export const apiFetch = browserClient.apiFetch
export const emitEndpointsChanged = browserClient.emitEndpointsChanged
export const getSessionEpoch = browserClient.getSessionEpoch
export const getContextId = browserClient.getContextId
export const setContext = browserClient.setContext
export const markAuthChanged = browserClient.markAuthChanged
