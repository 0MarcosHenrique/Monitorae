/**
 * Mensagem mostrada depois de criar um monitor (01C.9).
 *
 * O backend salva o monitor ANTES de agendá-lo. Se o agendamento falhar (ex.: Redis indisponível), ele responde sucesso
 * com `meta.scheduling = "pending"`: o monitor existe e um reconciliador o agenda sozinho em até ~1 minuto. A interface
 * não pode dizer "agendado" nesse caso, nem tratar como falha (o monitor FOI salvo; repetir o POST criaria outro).
 */
export type CreateEndpointBody = {
  success?: boolean
  meta?: { scheduling?: string }
} | null | undefined

export const SCHEDULED_MESSAGE = 'Endpoint created and scheduled.'
export const SCHEDULING_PENDING_MESSAGE =
  'Endpoint saved. Scheduling is pending and the system will retry it automatically; the first check may take a little longer.'

export function creationSuccessMessage(body: CreateEndpointBody) {
  return body?.meta?.scheduling === 'pending' ? SCHEDULING_PENDING_MESSAGE : SCHEDULED_MESSAGE
}
