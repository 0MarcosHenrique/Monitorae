'use client'

import { FormEvent, useEffect, useRef, useState, useTransition } from 'react'
import {
  apiFetch,
  authResyncEvent,
  ensureIdentity,
  isAuthBusyError,
  isStaleSessionError,
  markAuthChanged,
  runAuthTransition,
  sessionConflictEvent,
  sessionExpiredEvent,
} from '@/lib/api'

/**
 * 409 `Session replacement conflict`: outra tentativa de entrada deste navegador ainda pode estar sendo concluída (ou o
 * resultado dela é desconhecido). O servidor libera a troca sozinho depois de um tempo limitado (até cerca de dois
 * minutos); não é um prazo exato. Nada é repetido, deslogado ou apagado automaticamente.
 */
const SESSION_CONFLICT_MESSAGE =
  'A previous sign-in may still be completing. Please wait up to about two minutes before trying again.'

type AuthMode = 'login' | 'register'

type AuthUser = {
  id: string
  email: string
  name: string | null
}

type AuthResponse = {
  success: boolean
  data: {
    user: AuthUser
    /** Identificador derivado (não secreto) da sessão atual; ver lib/api.ts. */
    contextId: string | null
  }
  error: unknown
}

export function AuthPanel() {
  const [mode, setMode] = useState<AuthMode>('login')
  const [user, setUser] = useState<AuthUser | null>(null)
  const [message, setMessage] = useState('')
  const [isPending, startTransition] = useTransition()

  const userRef = useRef<AuthUser | null>(null)

  const applyUser = (next: AuthUser | null) => {
    userRef.current = next
    setUser(next)
  }

  // A sessão vive num cookie HttpOnly: a única forma de saber quem está logado é perguntar ao servidor.
  // `ensureIdentity` compartilha UMA consulta a /me com todas as chamadas privadas (que esperam por ela) e já cuida de
  // respostas que ficaram obsoletas durante a consulta. Usada na carga inicial, quando outra aba muda a autenticação,
  // quando o servidor recusa o contexto e quando esta aba volta a ficar visível.
  const syncIdentity = async (force: boolean) => {
    try {
      const result = await ensureIdentity<AuthUser>({ force })
      const previous = userRef.current

      applyUser(result.user)

      if (previous?.id !== result.user?.id && (previous || force)) {
        setMessage(result.user ? `Signed in as ${result.user.email} (changed in another tab).` : 'You were signed out in another tab.')
      }
    } catch {
      // falha de rede/503: mantém o estado atual; operações privadas continuam esperando a identidade (sem enviar nada)
    }
  }

  useEffect(() => {
    void syncIdentity(false)

    const handleExpired = () => {
      applyUser(null)
      setMessage('Your session expired. Sign in again.')
      markAuthChanged(null)
    }
    const handleResync = () => {
      void syncIdentity(true)
    }
    const handleConflict = () => {
      setMessage('Your session changed in another tab. Nothing was sent; review the data and try again.')
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void syncIdentity(true)
      }
    }

    window.addEventListener(sessionExpiredEvent, handleExpired)
    window.addEventListener(authResyncEvent, handleResync)
    window.addEventListener(sessionConflictEvent, handleConflict)
    document.addEventListener('visibilitychange', handleVisibility)

    return () => {
      window.removeEventListener(sessionExpiredEvent, handleExpired)
      window.removeEventListener(authResyncEvent, handleResync)
      window.removeEventListener(sessionConflictEvent, handleConflict)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const formData = new FormData(form)

    const payload = {
      email: String(formData.get('email')),
      password: String(formData.get('password')),
      name: mode === 'register' ? String(formData.get('name') || '') || undefined : undefined,
    }

    setMessage('')

    startTransition(async () => {
      try {
        // Exclusão mútua entre abas durante TODA a transição: requisição, leitura da resposta e atualização do estado.
        await runAuthTransition(async (signal) => {
          const response = await apiFetch(`/api/auth/${mode}`, {
            method: 'POST',
            body: JSON.stringify(payload),
            signal,
          })
          const body = (await response.json()) as AuthResponse

          if (!response.ok || !body.success) {
            if (response.status === 409 && body.error === 'Session replacement conflict') {
              setMessage(SESSION_CONFLICT_MESSAGE)
            } else if (response.status === 503) {
              setMessage(
                mode === 'register'
                  ? 'Service unavailable. Your account may have been created: try signing in.'
                  : 'Service unavailable. Try again in a moment.',
              )
            } else {
              setMessage(mode === 'login' ? 'Invalid login.' : 'Could not register.')
            }
            return
          }

          applyUser(body.data.user)
          form.reset()
          setMessage('Authenticated.')
          // Nova sessão: descarta token CSRF e respostas em voo da conta anterior, avisa as outras abas e recarrega o painel.
          markAuthChanged(body.data.contextId, { user: body.data.user })
        })
      } catch (err) {
        if (isStaleSessionError(err)) return
        if (isAuthBusyError(err)) {
          setMessage('Another authentication change is in progress. Try again in a moment.')
          return
        }
        setMessage('Could not connect to auth API.')
      }
    })
  }

  function handleLogout() {
    setMessage('')

    startTransition(async () => {
      try {
        await runAuthTransition(async (signal) => {
          const response = await apiFetch('/api/auth/logout', { method: 'POST', signal })

          if (!response.ok) {
            setMessage('Could not log out. Try again.')
            return
          }

          applyUser(null)
          markAuthChanged(null)
        })
      } catch (err) {
        if (isStaleSessionError(err)) return
        setMessage(isAuthBusyError(err) ? 'Another authentication change is in progress. Try again in a moment.' : 'Could not log out. Try again.')
      }
    })
  }

  return (
    <div className="auth-panel">
      <div>
        <h2>Account</h2>
        <p>{user ? `Signed in as ${user.email}` : 'Use an account to keep new monitors under your user.'}</p>
      </div>

      {user ? (
        <button className="secondary-button" disabled={isPending} onClick={handleLogout} type="button">
          Logout
        </button>
      ) : (
        <form className="auth-form" onSubmit={handleSubmit}>
          <div className="auth-tabs" role="tablist" aria-label="Auth mode">
            <button
              className={mode === 'login' ? 'active' : ''}
              onClick={() => setMode('login')}
              type="button"
            >
              Login
            </button>
            <button
              className={mode === 'register' ? 'active' : ''}
              onClick={() => setMode('register')}
              type="button"
            >
              Register
            </button>
          </div>

          {mode === 'register' ? (
            <input name="name" placeholder="Name" />
          ) : null}
          <input name="email" placeholder="Email" required type="email" />
          <input name="password" minLength={8} placeholder="Password" required type="password" />
          <button disabled={isPending} type="submit">
            {isPending ? 'Please wait...' : mode === 'login' ? 'Login' : 'Create account'}
          </button>
        </form>
      )}

      {message ? <p className="auth-message">{message}</p> : null}
    </div>
  )
}
