'use client'

import { FormEvent, useEffect, useState, useTransition } from 'react'
import { apiFetch, isStaleSessionError, markAuthChanged, markSessionConfirmed, sessionExpiredEvent } from '@/lib/api'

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
  }
  error: unknown
}

export function AuthPanel() {
  const [mode, setMode] = useState<AuthMode>('login')
  const [user, setUser] = useState<AuthUser | null>(null)
  const [message, setMessage] = useState('')
  const [isPending, startTransition] = useTransition()

  // A sessão vive num cookie HttpOnly: a única forma de saber se há login é perguntar ao servidor.
  useEffect(() => {
    let cancelled = false

    apiFetch('/api/auth/me')
      .then((response) => (response.ok ? (response.json() as Promise<AuthResponse>) : null))
      .then((body) => {
        if (cancelled || !body?.success) {
          return
        }

        markSessionConfirmed()
        setUser(body.data.user)
      })
      .catch(() => undefined)

    const handleExpired = () => {
      setUser(null)
      setMessage('Your session expired. Sign in again.')
      markAuthChanged(false)
    }

    window.addEventListener(sessionExpiredEvent, handleExpired)

    return () => {
      cancelled = true
      window.removeEventListener(sessionExpiredEvent, handleExpired)
    }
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
          setMessage(mode === 'login' ? 'Invalid login.' : 'Could not register.')
          return
        }

        setUser(body.data.user)
        form.reset()
        setMessage('Authenticated.')
        // Nova sessão: descarta token CSRF e respostas em voo da conta anterior e recarrega o painel.
        markAuthChanged(true)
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

        setUser(null)
        markAuthChanged(false)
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
