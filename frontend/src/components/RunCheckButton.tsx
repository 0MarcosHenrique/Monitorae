'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { apiFetch, emitEndpointsChanged, isStaleSessionError } from '@/lib/api'

type RunCheckButtonProps = {
  endpointId: string
}

export function RunCheckButton({ endpointId }: RunCheckButtonProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState('')

  function handleRunCheck() {
    setError('')

    startTransition(async () => {
      try {
        const response = await apiFetch(`/api/endpoints/${endpointId}/check`, {
          method: 'POST',
          body: JSON.stringify({}),
        })
        const body = await response.json()

        if (!response.ok || !body.success) {
          setError('Check failed')
          return
        }

        emitEndpointsChanged()
        router.refresh()
      } catch (err) {
        if (isStaleSessionError(err)) return
        setError('Check failed')
      }
    })
  }

  return (
    <div className="row-actions">
      <button className="secondary-button" disabled={isPending} onClick={handleRunCheck} type="button">
        {isPending ? 'Checking...' : 'Run check'}
      </button>
      {error ? <span>{error}</span> : null}
    </div>
  )
}
