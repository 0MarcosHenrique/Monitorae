/**
 * Cliente da API com sessão por cookie HttpOnly.
 *
 * - O navegador guarda o cookie de sessão; o JavaScript NUNCA o lê nem o armazena.
 * - O token CSRF fica apenas em memória (variável do módulo), nunca em localStorage/sessionStorage.
 * - Cada troca de conta/logout incrementa uma "época": respostas de requisições iniciadas
 *   antes da troca são descartadas (StaleSessionError) e não atualizam a tela.
 */

export const apiBaseUrl = process.env.NEXT_PUBLIC_BACKEND_URL || 'http://localhost:3001'

export const authChangedEvent = 'monitorae:auth-changed'
export const sessionExpiredEvent = 'monitorae:session-expired'
export const endpointsChangedEvent = 'monitorae:endpoints-changed'

const CSRF_ERROR = 'Invalid or missing CSRF token'
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

let csrfToken: string | null = null
let epoch = 0
let signedIn = false

// Limpeza única do modelo antigo (token Bearer em localStorage). Só remove; nunca lê nem grava.
if (typeof window !== 'undefined') {
  try {
    window.localStorage.removeItem('monitorae.authToken')
  } catch {
    // armazenamento indisponível: nada a limpar
  }
}

export class StaleSessionError extends Error {
  constructor() {
    super('Response discarded: the session changed while the request was in flight')
    this.name = 'StaleSessionError'
  }
}

export const isStaleSessionError = (error: unknown): error is StaleSessionError => error instanceof StaleSessionError

export const emitEndpointsChanged = () => {
  window.dispatchEvent(new Event(endpointsChangedEvent))
}

/** Época atual da sessão; muda a cada login, registro, logout ou expiração. */
export const getSessionEpoch = () => epoch

/** Chamar após login, registro, logout ou expiração: invalida o token CSRF e respostas em voo, e avisa a UI. */
export const markAuthChanged = (nextSignedIn: boolean) => {
  epoch += 1
  csrfToken = null
  signedIn = nextSignedIn
  window.dispatchEvent(new Event(authChangedEvent))
}

/** Marca que o servidor confirmou uma sessão ativa (ex.: GET /me) sem disparar recarregamentos. */
export const markSessionConfirmed = () => {
  signedIn = true
}

const loadCsrfToken = async () => {
  const response = await fetch(`${apiBaseUrl}/api/auth/csrf`, { credentials: 'include', cache: 'no-store' })
  const body = (await response.json()) as { success: boolean; data?: { csrfToken?: string } }
  const token = body.data?.csrfToken

  if (!response.ok || !body.success || !token) {
    throw new Error('Could not obtain a CSRF token')
  }

  csrfToken = token

  return token
}

const isCsrfFailure = async (response: Response) => {
  if (response.status !== 403) {
    return false
  }

  try {
    const body = (await response.clone().json()) as { error?: unknown }

    return body.error === CSRF_ERROR
  } catch {
    return false
  }
}

const send = async (path: string, init: RequestInit, method: string) => {
  const headers = new Headers(init.headers)

  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }

  if (UNSAFE_METHODS.has(method)) {
    headers.set('X-CSRF-Token', csrfToken ?? (await loadCsrfToken()))
  }

  return fetch(`${apiBaseUrl}${path}`, { ...init, method, headers, credentials: 'include', cache: 'no-store' })
}

/**
 * fetch com credenciais, CSRF automático (com uma nova tentativa se o token estiver velho)
 * e descarte de respostas obsoletas. Lança StaleSessionError se a sessão mudou no meio do caminho.
 */
export const apiFetch = async (path: string, init: RequestInit = {}) => {
  const startedAtEpoch = epoch
  const method = (init.method || 'GET').toUpperCase()

  let response = await send(path, init, method)

  if (UNSAFE_METHODS.has(method) && (await isCsrfFailure(response))) {
    csrfToken = null
    response = await send(path, init, method)
  }

  if (epoch !== startedAtEpoch) {
    throw new StaleSessionError()
  }

  if (response.status === 401 && signedIn && !path.startsWith('/api/auth/')) {
    // Sessão expirou/foi revogada no servidor: a UI volta ao estado deslogado (sem laço de recarga).
    signedIn = false
    window.dispatchEvent(new Event(sessionExpiredEvent))
  }

  return response
}
