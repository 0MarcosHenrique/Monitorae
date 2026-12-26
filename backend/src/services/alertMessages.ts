import { safeUrlLabel } from '../lib/safeLog'

/**
 * Texto de alerta seguro: sem caracteres de controle, com tamanho limitado, e a URL reduzida a `protocolo//host[:porta]`
 * (sem credenciais, caminho nem query, onde ficam tokens e chaves de API).
 */
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g

export const MAX_ALERT_LENGTH = 1500

export const sanitizeAlertText = (text: string, max = MAX_ALERT_LENGTH): string => text.replace(CONTROL, ' ').replace(/ {2,}/g, ' ').trim().slice(0, max)

/** O nome é texto do usuário: sem quebras de linha (não pode forjar linhas extras). */
export const describeMonitor = (name: string, url: string): string => `"${sanitizeAlertText(name, 100).replace(/\s+/g, ' ')}" (${safeUrlLabel(url)})`
