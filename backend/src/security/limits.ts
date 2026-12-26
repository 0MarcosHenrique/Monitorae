/**
 * Limites operacionais do Monitorae (01C.4). Valores fixos no código: nenhuma variável de ambiente nem campo de
 * requisição os altera. Justificativas e impacto em docs/ssrf-destination-policy.md (seção 11).
 */
import { MAX_URL_LENGTH } from './destinationPolicy'

export const LIMITS = {
  /** Monitores ATIVOS por usuário. Cada um gera 2.880 checks/dia no intervalo mínimo. */
  maxActiveMonitorsPerUser: 25,
  minIntervalSeconds: 30,
  maxIntervalSeconds: 86_400,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 30_000,
  maxUrlLength: MAX_URL_LENGTH,
  maxNameLength: 100,
  maxHeaders: 20,
  maxHeaderNameLength: 100,
  maxHeaderValueLength: 4_096,
  maxHeadersTotalBytes: 8_192,
  maxBodyBytes: 65_536,
  maxExpectedBodyContains: 500,
  maxExpectedStatuses: 20,
  /** Checks manuais (POST /:id/check) por usuário, janela fixa de 60 s. */
  manualChecksPerMinute: 10,
  /** Checks manuais simultâneos em um processo da API (todos os usuários). */
  manualChecksInFlight: 8,
  /** Jobs de check processados em paralelo por worker. */
  workerConcurrency: 4,
  /** Checks do MESMO usuário em execução ao mesmo tempo (isolamento: um usuário não ocupa todos os slots). */
  workerInFlightPerUser: 2,
} as const
