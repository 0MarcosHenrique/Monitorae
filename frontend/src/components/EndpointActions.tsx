'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { apiFetch, emitEndpointsChanged, isStaleSessionError } from '@/lib/api'

type EndpointActionsProps = {
  endpointId: string
  endpointName: string
}

export function EndpointActions({ endpointId, endpointName }: EndpointActionsProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')

  function handleDelete() {
    const confirmed = window.confirm(`Remove monitor "${endpointName}"?`)

    if (!confirmed) {
      return
    }

    setError('')

    startTransition(async () => {
      try {
        const response = await apiFetch(`/api/endpoints/${endpointId}`, { method: 'DELETE' })
        const body = await response.json()

        if (!response.ok || !body.success) {
          setError('Could not remove')
          return
        }

        emitEndpointsChanged()
        router.refresh()
      } catch (err) {
        if (isStaleSessionError(err)) return
        setError('Could not remove')
      }
    })
  }

  return (
    <div className="row-actions">
      <button className="danger-button" disabled={isPending} onClick={handleDelete} type="button">
        {isPending ? 'Removing...' : 'Remove'}
      </button>
      {error ? <span>{error}</span> : null}
    </div>
  )
}
