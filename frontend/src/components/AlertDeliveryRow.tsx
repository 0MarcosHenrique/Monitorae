/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { presentAlert, type AlertView } from '../lib/alertDelivery'

type Props = { alert: AlertView; formatDate: (value: string) => string }

/** Uma linha do histórico de alertas com o estado da entrega. Somente apresentação: sem rede, sem estado. */
export function AlertDeliveryRow({ alert, formatDate }: Props) {
  const view = presentAlert(alert)

  return (
    <div className="list-row" data-testid="alert-row" data-delivery-label={view.label}>
      <div className="row-heading">
        <strong>
          {alert.type} via {alert.channel}
        </strong>
        <span className={`mini-badge ${view.tone}`} data-testid="delivery-badge">
          {view.label}
          {view.legacy ? ' (legacy)' : ''}
        </span>
      </div>
      <span>Event: {formatDate(alert.createdAt)}</span>
      <span data-testid="delivery-summary">{view.summary}</span>
      {view.attempts ? <span data-testid="delivery-attempts">{view.attempts}</span> : null}
      {view.nextAttemptAt ? <span data-testid="delivery-next">Next attempt: {formatDate(view.nextAttemptAt)}</span> : null}
      {view.acceptedAt ? <span data-testid="delivery-accepted">Accepted by provider: {formatDate(view.acceptedAt)}</span> : null}
      {view.reason ? <span data-testid="delivery-reason">Reason: {view.reason}</span> : null}
      {view.note ? <span data-testid="delivery-note">{view.note}</span> : null}
      <p>{alert.message}</p>
    </div>
  )
}
