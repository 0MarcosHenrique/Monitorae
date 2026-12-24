'use client'

import { FormEvent, useEffect, useRef, useState, useTransition } from 'react'
import {
  apiFetch,
  authResyncEvent,
  getContextId,
  getSessionEpoch,
  isStaleSessionError,
  markAuthChanged,
  sessionConflictEvent,
  sessionExpiredEvent,
  setContext,
} from '@/lib/api'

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
  const syncing = useRef(false)
  const syncAgain = useRef(false)

  const applyUser = (next: AuthUser | null) => {
    userRef.current = next
    setUser(next)
  }

  // A sessão vive num cookie HttpOnly: a única forma de saber quem está logado é perguntar ao servidor.
  // Usada na carga inicial, quando outra aba muda a autenticação e quando esta aba volta a ficar visível.
  const syncIdentity = async (initial = false) => {
    if (syncing.current) {
      syncAgain.current = true
      return
    }

    syncing.current = true

    try {
      const startedAtEpoch = getSessionEpoch()
      const response = await apiFetch('/api/auth/me')

      if (getSessionEpoch() !== startedAtEpoch) {
        syncAgain.current = true
        return
      }

      if (!response.ok) {
        if (response.status === 401 && (userRef.current || getContextId())) {
          applyUser(null)
          markAuthChanged(null, { broadcast: false })
          setMessage('You were signed out in another tab.')
        }

        return
      }

      const body = (await response.json()) as AuthResponse

      if (getSessionEpoch() !== startedAtEpoch || !body.success) {
        syncAgain.current = true
        return
      }

      const changed = body.data.contextId !== getContextId() || body.data.user.id !== userRef.current?.id

      if (initial) {
        setContext(body.data.contextId)
        applyUser(body.data.user)
        return
      }

      applyUser(body.data.user)

      if (changed) {
        // Outra aba trocou de sessão/conta: descarta tudo o que esta aba mostrava e recarrega.
        markAuthChanged(body.data.contextId, { broadcast: false })
        setMessage(`Signed in as ${body.data.user.email} (changed in another tab).`)
      }
    } catch (error) {
      if (!isStaleSessionError(error)) {
        // falha de rede/503: mantém o estado atual; o servidor continua recusando contexto divergente (409)
      }
    } finally {
      syncing.current = false

      if (syncAgain.current) {
        syncAgain.current = false
        void syncIdentity()
      }
    }
  }

  useEffect(() => {
    void syncIdentity(true)

    const handleExpired = () => {
      applyUser(null)
      setMessage('Your session expired. Sign in again.')
      markAuthChanged(null)
    }
    const handleResync = () => {
      void syncIdentity()
    }
    const handleConflict = () => {
      setMessage('Your session changed in another tab. Nothing was sent; review the data and try again.')
    }
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void syncIdentity()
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
        const response = await apiFetch(`/api/auth/${mode}`, {
          method: 'POST',
          body: JSON.stringify(payload),
        })
        const body = (await response.json()) as AuthResponse

        if (!response.ok || !body.success) {
          if (response.status === 503) {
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
        markAuthChanged(body.data.contextId)
      } catch (err) {
        if (isStaleSessionError(err)) return
        setMessage('Could not connect to auth API.')
      }
    })
  }

  function handleLogout() {
    setMessage('')

    startTransition(async () => {
      try {
        const response = await apiFetch('/api/auth/logout', { method: 'POST' })

        if (!response.ok) {
          setMessage('Could not log out. Try again.')
          return
        }

        applyUser(null)
        markAuthChanged(null)
      } catch (err) {
        if (isStaleSessionError(err)) return
        setMessage('Could not log out. Try again.')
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
