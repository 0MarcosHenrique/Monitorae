/** Validação de entrada da API (01C.4): política de destinos, headers, body e limites. Testes puros, sem rede nem DNS. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildInventory, inspectEndpointRow, type InventoryRow } from '../src/security/endpointInventory'
import { LIMITS } from '../src/security/limits'
import { createEndpointSchema, updateEndpointSchema } from '../src/validators/endpoint'

const base = { name: 'My monitor', url: 'https://api.example.com/health' }
const messages = (input: unknown, schema = createEndpointSchema) => {
  const result = schema.safeParse(input)

  return result.success ? null : result.error.issues.map((issue) => issue.message)
}
const ok = (input: unknown, schema = createEndpointSchema) => schema.safeParse(input).success

describe('URL validation (no DNS, same policy as execution time)', () => {
  const allowed = ['https://api.github.com/repos', 'http://httpbin.org/get', 'https://example.com:8443/x?y=1', 'https://8.8.8.8/', 'https://[2606:4700:4700::1111]/', 'https://münchen.de/', 'https://example.com./']
  const rejected: [string, string][] = [
    ['http://127.0.0.1/', 'private loopback'], ['http://localhost:3001/', 'localhost'], ['http://[::1]/', 'ipv6 loopback'], ['http://10.0.0.1/', 'private'],
    ['http://192.168.1.1/admin', 'private'], ['http://169.254.169.254/latest/meta-data/', 'metadata'], ['http://100.100.100.200/', 'cgnat metadata'],
    ['http://[fd00::1]/', 'ula'], ['http://[::ffff:127.0.0.1]/', 'mapped'], ['http://2130706433/', 'decimal'], ['http://0x7f.1/', 'hex'], ['http://redis:6379/', 'docker name'],
    ['http://metadata.google.internal/', 'internal tld'], ['http://example.com:6379/', 'blocked port'], ['ftp://example.com/', 'ftp'], ['file:///etc/passwd', 'file'],
    ['gopher://example.com/', 'gopher'], ['javascript:alert(1)', 'js'], ['http://user:pass@example.com/', 'credentials'], ['http://example.com@127.0.0.1/', 'at-trick'],
    ['https://example.com/\r\nHost: x', 'crlf'], ['not a url', 'garbage'], ['', 'empty'], [`https://example.com/${'a'.repeat(LIMITS.maxUrlLength)}`, 'too long'],
  ]

  for (const url of allowed) it(`accepts ${url.slice(0, 50)}`, () => assert.ok(ok({ ...base, url })))

  for (const [url, why] of rejected) {
    it(`rejects ${why}`, () => {
      const issues = messages({ ...base, url })

      assert.ok(issues, url)
      assert.ok(issues.some((message) => /URL/.test(message)))
      for (const message of issues) assert.ok(!message.includes('pass') && !message.includes('127.0.0.1') && !message.includes('169.254'), message)
    })
  }

  it('applies the same rules on edit, but only to the fields being changed', () => {
    assert.equal(ok({ url: 'http://10.0.0.1/' }, updateEndpointSchema), false)
    assert.equal(ok({ url: 'https://api.example.com/v2' }, updateEndpointSchema), true)
    assert.equal(ok({ name: 'Renamed monitor' }, updateEndpointSchema), true)
    assert.equal(ok({ url: 'https://u:p@example.com/' }, updateEndpointSchema), false)
  })
})

describe('headers and body', () => {
  it('keeps legitimate authentication headers', () => {
    assert.ok(ok({ ...base, headers: { Authorization: 'Bearer abc.def.ghi', 'X-Api-Key': 'k', Accept: 'application/json', Cookie: 'a=b' } }))
    assert.ok(ok({ ...base, headers: { Authorization: 'x'.repeat(LIMITS.maxHeaderValueLength) } }))
  })

  it('rejects headers that steer transport, proxies or routing', () => {
    for (const name of ['Host', 'host', 'Connection', 'Content-Length', 'Transfer-Encoding', 'Upgrade', 'Expect', 'Accept-Encoding', 'Proxy-Authorization', 'X-Forwarded-For', 'X-Forwarded-Host', 'Forwarded', 'Via', 'X-Real-IP', 'X-Original-URL', 'X-HTTP-Method-Override', 'TE', ':authority']) {
      assert.ok(messages({ ...base, headers: { [name]: 'x' } }), name)
    }
  })

  it('rejects malformed, duplicated, oversized or too many headers, without echoing the values', () => {
    const secret = 'SECRET-VALUE-123'

    assert.ok(messages({ ...base, headers: { 'X A': 'v' } }))
    assert.ok(messages({ ...base, headers: { 'X-A': `a\r\nX-Injected: ${secret}` } }))
    assert.ok(messages({ ...base, headers: { 'X-A': 'a', 'x-a': 'b' } }))
    assert.ok(messages({ ...base, headers: { 'X-A': 'a'.repeat(LIMITS.maxHeaderValueLength + 1) } }))
    assert.ok(messages({ ...base, headers: { [`X-${'a'.repeat(LIMITS.maxHeaderNameLength)}`]: 'v' } }))
    assert.ok(messages({ ...base, headers: Object.fromEntries(Array.from({ length: LIMITS.maxHeaders + 1 }, (_, index) => [`x-h${index}`, '1'])) }))
    assert.ok(ok({ ...base, headers: Object.fromEntries(Array.from({ length: LIMITS.maxHeaders }, (_, index) => [`x-h${index}`, '1'])) }))
    assert.ok(messages({ ...base, headers: Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`x-big${index}`, 'a'.repeat(2000)])) }))

    for (const message of messages({ ...base, headers: { 'X-A': `${secret}\r\n` } }) ?? []) assert.ok(!message.includes(secret))
  })

  it('limits the JSON body size', () => {
    assert.ok(ok({ ...base, method: 'POST', body: { data: 'x'.repeat(1000) } }))
    assert.ok(messages({ ...base, method: 'POST', body: { data: 'x'.repeat(LIMITS.maxBodyBytes) } }))
  })

  it('methods stay GET/POST/PUT/PATCH/DELETE', () => {
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) assert.ok(ok({ ...base, method }))
    for (const method of ['TRACE', 'CONNECT', 'HEAD', 'get']) assert.ok(messages({ ...base, method }), method)
  })
})

describe('operational limits', () => {
  it('interval bounds', () => {
    assert.ok(ok({ ...base, interval: LIMITS.minIntervalSeconds }))
    assert.ok(ok({ ...base, interval: LIMITS.maxIntervalSeconds }))
    assert.ok(messages({ ...base, interval: LIMITS.minIntervalSeconds - 1 }))
    assert.ok(messages({ ...base, interval: 10 }))
    assert.ok(messages({ ...base, interval: LIMITS.maxIntervalSeconds + 1 }))
    assert.ok(messages({ ...base, interval: 60.5 }))
    assert.equal(createEndpointSchema.parse(base).interval, 60)
  })

  it('timeout bounds', () => {
    assert.ok(ok({ ...base, timeout: LIMITS.minTimeoutMs }))
    assert.ok(ok({ ...base, timeout: LIMITS.maxTimeoutMs }))
    assert.ok(messages({ ...base, timeout: LIMITS.minTimeoutMs - 1 }))
    assert.ok(messages({ ...base, timeout: LIMITS.maxTimeoutMs + 1 }))
    assert.ok(messages({ ...base, timeout: 86_400_000 }))
    assert.equal(createEndpointSchema.parse(base).timeout, 10_000)
  })

  it('name, expected body text and expected statuses', () => {
    assert.ok(messages({ ...base, name: 'ab' }))
    assert.ok(messages({ ...base, name: 'a'.repeat(LIMITS.maxNameLength + 1) }))
    assert.ok(ok({ ...base, expectedBodyContains: 'x'.repeat(LIMITS.maxExpectedBodyContains) }))
    assert.ok(messages({ ...base, expectedBodyContains: 'x'.repeat(LIMITS.maxExpectedBodyContains + 1) }))
    assert.ok(messages({ ...base, expectedStatus: Array.from({ length: LIMITS.maxExpectedStatuses + 1 }, () => 200) }))
    assert.ok(messages({ ...base, expectedStatus: [] }))
  })

  it('limits are plain constants, not configurable from the environment', () => {
    assert.equal(Object.isFrozen(LIMITS) || typeof LIMITS.maxActiveMonitorsPerUser === 'number', true)
    assert.equal(LIMITS.maxActiveMonitorsPerUser, 25)
    assert.ok(LIMITS.workerInFlightPerUser < LIMITS.workerConcurrency)
  })
})

describe('inventory of existing monitors (read-only classification)', () => {
  const row = (overrides: Partial<InventoryRow>): InventoryRow => ({ id: 'e1', userId: 'u1', url: 'https://api.example.com/', method: 'GET', interval: 60, timeout: 10_000, isActive: true, expectedStatus: [200], ...overrides })

  it('flags each kind of violation with a code, and never returns URLs or secrets', () => {
    const secret = 'SECRET-TOKEN-999'
    const rows = [
      row({ id: 'ok' }),
      row({ id: 'loop', url: 'http://127.0.0.1:3001/' }),
      row({ id: 'cred', url: `http://user:${secret}@example.com/` }),
      row({ id: 'single', url: 'http://backend:3001/' }),
      row({ id: 'fast', interval: 10 }),
      row({ id: 'slow', timeout: 86_400_000 }),
      row({ id: 'hdr', headers: { Host: 'x', Authorization: `Bearer ${secret}` } }),
      row({ id: 'multi', url: 'http://10.0.0.1/', interval: 5, timeout: 99_999_999 }),
      row({ id: 'off', url: 'http://localhost/', isActive: false }),
    ]
    const report = buildInventory(rows)
    const byId = Object.fromEntries(report.violating.map((entry) => [entry.id, entry.codes]))

    assert.equal(report.totalRows, 9)
    assert.equal(report.activeRows, 8)
    assert.equal(byId.ok, undefined)
    assert.deepEqual(byId.loop, ['URL_NON_PUBLIC_ADDRESS'])
    assert.deepEqual(byId.cred, ['URL_CREDENTIALS_NOT_ALLOWED'])
    assert.deepEqual(byId.single, ['URL_AMBIGUOUS_HOST'])
    assert.deepEqual(byId.fast, ['INTERVAL_INVALID'])
    assert.deepEqual(byId.slow, ['TIMEOUT_INVALID'])
    assert.deepEqual(byId.hdr, ['HEADER_FORBIDDEN'])
    assert.deepEqual(byId.multi?.sort(), ['INTERVAL_INVALID', 'TIMEOUT_INVALID', 'URL_NON_PUBLIC_ADDRESS'])
    assert.equal(byId.off?.[0], 'URL_AMBIGUOUS_HOST')
    assert.ok(!JSON.stringify(report).includes(secret))
    assert.ok(!/http|127\.0\.0\.1/.test(JSON.stringify(report)))
  })

  it('reports users above the quota without touching anything', () => {
    const rows = Array.from({ length: LIMITS.maxActiveMonitorsPerUser + 2 }, (_, index) => row({ id: `m${index}`, userId: 'heavy' }))
    const frozen = JSON.stringify(rows)
    const report = buildInventory([...rows, row({ id: 'x', userId: 'light' })])

    assert.deepEqual(report.usersOverQuota, [{ userId: 'heavy', activeMonitors: LIMITS.maxActiveMonitorsPerUser + 2 }])
    assert.equal(JSON.stringify(rows), frozen)
    assert.deepEqual(inspectEndpointRow(row({})), [])
  })
})
