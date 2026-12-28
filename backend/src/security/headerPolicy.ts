/**
 * Política de headers fornecidos pelo usuário (compartilhada pela API e pelo conector). Authorization e Cookie
 * são permitidos para APIs públicas legítimas; headers que controlam transporte, proxies ou roteamento não.
 */
export const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'te', 'upgrade', 'trailer', 'keep-alive', 'expect',
  'accept-encoding', 'content-encoding', 'forwarded', 'via', 'x-real-ip', 'x-original-url', 'x-rewrite-url',
  'x-http-method', 'x-http-method-override', 'x-method-override', 'http2-settings',
])
export const FORBIDDEN_HEADER_PREFIXES = ['proxy-', 'x-forwarded-', 'x-envoy-', ':']
export const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
export const HEADER_VALUE_FORBIDDEN = /[^\t\u0020-\u007e\u0080-\u00ff]/

export const isForbiddenHeaderName = (name: string): boolean => {
  const lower = name.toLowerCase()

  return FORBIDDEN_HEADERS.has(lower) || FORBIDDEN_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix))
}
