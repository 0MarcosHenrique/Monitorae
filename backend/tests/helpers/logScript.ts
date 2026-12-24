// Processo filho dos testes de logs: roda a aplicação REAL com logger ativo e valores descartáveis.
// Não imprime segredos: a última linha "SECRETS {...}" é lida (e removida) pelo teste pai.
import { buildApp } from '../../src/app'

const ORIGIN = 'http://localhost:3000'

;(async () => {
  const app = await buildApp({ logger: true })
  await app.ready()
  const pw = process.env.SENTINEL_PW as string
  const jar = new Map<string, string>()
  const call = async (method: string, url: string, body?: unknown, extra: Record<string, string> = {}, csrf?: string) => {
    const headers: Record<string, string> = { origin: ORIGIN, ...extra }
    if (jar.size && !headers.cookie) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    if (csrf) headers['x-csrf-token'] = csrf
    const response = await app.inject({ method: method as 'GET', url, headers, payload: body as object | undefined })
    for (const cookie of response.cookies) {
      if (cookie.value === '' || cookie.maxAge === 0) jar.delete(cookie.name)
      else jar.set(cookie.name, cookie.value)
    }
    return response
  }
  const token = async () => (await call('GET', '/api/auth/csrf')).json().data.csrfToken as string

  let csrf = await token()
  const email = `log${Date.now()}@example.test`
  const registered = await call('POST', '/api/auth/register', { email, password: pw, name: 'Log Test' }, {}, csrf)
  const sessionId = jar.get('monitorae_session') ?? ''
  const csrfSecretCookie = jar.get('monitorae_csrf') ?? ''
  const contextId = (registered.json().data?.contextId as string) ?? ''
  csrf = await token()
  await call('GET', '/api/auth/me')
  await call('POST', '/api/auth/login', { email, password: `${pw}x` }, {}, csrf) // senha errada
  await call('POST', '/api/auth/login', { email, password: pw }, {}, 'SENTINEL_BADTOKEN_invalid') // CSRF inválido
  await call('POST', '/api/auth/login', `{"email":"a@b.c","password":"${pw}"` as never, { 'content-type': 'application/json' }, csrf) // JSON malformado com a senha
  await call('GET', '/api/endpoints', undefined, { cookie: 'monitorae_session=SENTINEL_FAKESESSION_0123456789abcdefghijklmnopqrstu' })
  await call('GET', '/api/endpoints', undefined, { 'x-auth-context': 'SENTINEL_FAKECONTEXT' })
  csrf = await token()
  await call('POST', '/api/auth/login', { email, password: pw }, {}, csrf) // com sessão anterior (falha se DEL estiver negado)
  csrf = await token()
  await call('POST', '/api/auth/logout', undefined, {}, csrf)
  console.log(`SECRETS ${JSON.stringify({ sessionId, csrfSecretCookie, csrfToken: csrf, contextId, pw })}`)
  await app.close()
  process.exit(0)
})()
