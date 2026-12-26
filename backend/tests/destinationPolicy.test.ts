/**
 * Política de destinos (SSRF) — Prompt 01C.1. Testes puros: sem rede, sem DNS, sem Docker.
 * Cada vetor é uma regressão: "URL sintaticamente válida" ≠ "destino permitido".
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  BLOCKED_PORTS,
  canonicalIpAddress,
  classifyIpAddress,
  isApprovedRemoteAddress,
  isPublicIpAddress,
  MAX_URL_LENGTH,
  RESERVED_TLDS,
  validateDestinationUrl,
  validateResolvedAddresses,
} from '../src/security/destinationPolicy'

type UrlVector = [description: string, url: string, expected: 'ok' | string, detail?: string]

const urlVectors: UrlVector[] = [
  // ---- destinos públicos legítimos
  ['public name http', 'http://example.com/', 'ok'],
  ['public name https with path/query', 'https://api.github.com/repos?per_page=1', 'ok'],
  ['public name with subdomains', 'https://a.b.c.example.org/health', 'ok'],
  ['public name with hyphen and digits', 'https://my-api-2.example.io/', 'ok'],
  ['explicit default port', 'https://example.com:443/x', 'ok'],
  ['alternative HTTP port 8080', 'http://example.com:8080/', 'ok'],
  ['alternative HTTPS port 8443', 'https://example.com:8443/', 'ok'],
  ['port 3000', 'http://example.com:3000/', 'ok'],
  ['public IPv4 literal', 'http://8.8.8.8/', 'ok'],
  ['public IPv4 literal with port', 'https://1.1.1.1:443/dns-query', 'ok'],
  ['public IPv6 literal', 'https://[2606:4700:4700::1111]/', 'ok'],
  ['public IPv6 literal, long form', 'https://[2606:4700:4700:0:0:0:0:1111]/', 'ok'],
  ['public IPv6 literal with port', 'http://[2001:4860:4860::8888]:8080/', 'ok'],
  ['uppercase scheme and host', 'HTTPS://API.Example.COM/Path', 'ok'],
  ['IDN host (Unicode) becomes punycode', 'https://münchen.de/', 'ok'],
  ['IDN host (CJK)', 'https://例え.jp/', 'ok'],
  ['punycode host', 'https://xn--mnchen-3ya.de/', 'ok'],
  ['trailing dot (absolute FQDN)', 'https://example.com./', 'ok'],
  ['fragment is dropped', 'https://example.com/#frag', 'ok'],
  ['name that merely looks like an IP prefix', 'https://127-0-0-1.example.com/', 'ok'],
  ['name containing the word localhost', 'https://localhost.example.com/', 'ok'],
  ['name containing "internal" as a non-final label', 'https://internal.example.com/', 'ok'],
  ['underscore label', 'https://_dmarc.example.com/', 'ok'],
  // ---- protocolos indevidos
  ['ftp', 'ftp://example.com/', 'UNSUPPORTED_PROTOCOL'],
  ['file', 'file:///etc/passwd', 'UNSUPPORTED_PROTOCOL'],
  ['gopher to redis port', 'gopher://127.0.0.1:6379/_PING', 'UNSUPPORTED_PROTOCOL'],
  ['javascript', 'javascript:alert(1)', 'UNSUPPORTED_PROTOCOL'],
  ['data', 'data:text/plain,hi', 'UNSUPPORTED_PROTOCOL'],
  ['websocket', 'ws://example.com/', 'UNSUPPORTED_PROTOCOL'],
  ['wss', 'wss://example.com/', 'UNSUPPORTED_PROTOCOL'],
  ['ssh', 'ssh://example.com/', 'UNSUPPORTED_PROTOCOL'],
  ['dict', 'dict://example.com:11211/', 'UNSUPPORTED_PROTOCOL'],
  ['ldap', 'ldap://example.com/', 'UNSUPPORTED_PROTOCOL'],
  ['scheme with no slashes (parser would accept it)', 'http:example.com', 'INVALID_URL'],
  ['scheme with one slash', 'http:/example.com', 'INVALID_URL'],
  ['scheme-relative', '//example.com/', 'INVALID_URL'],
  ['no scheme', 'example.com/health', 'INVALID_URL'],
  ['only a path', '/etc/passwd', 'INVALID_URL'],
  // ---- credenciais
  ['user:pass', 'http://user:pass@example.com/', 'CREDENTIALS_NOT_ALLOWED'],
  ['user only', 'https://user@example.com/', 'CREDENTIALS_NOT_ALLOWED'],
  ['empty credentials', 'http://@example.com/', 'CREDENTIALS_NOT_ALLOWED'],
  ['empty user with password', 'http://:pw@example.com/', 'CREDENTIALS_NOT_ALLOWED'],
  ['@ trick pointing at loopback', 'http://example.com@127.0.0.1/', 'CREDENTIALS_NOT_ALLOWED'],
  ['@ trick pointing at metadata', 'http://example.com@169.254.169.254/', 'CREDENTIALS_NOT_ALLOWED'],
  ['userinfo with encoded @', 'http://a%40b@example.com/', 'CREDENTIALS_NOT_ALLOWED'],
  ['userinfo + port', 'http://u:p@example.com:8080/', 'CREDENTIALS_NOT_ALLOWED'],
  // ---- loopback / não especificado
  ['localhost (single label)', 'http://localhost/', 'AMBIGUOUS_HOST'],
  ['localhost uppercase', 'http://LOCALHOST/', 'AMBIGUOUS_HOST'],
  ['localhost with trailing dot', 'http://localhost./', 'AMBIGUOUS_HOST'],
  ['subdomain of localhost', 'http://app.localhost/', 'RESERVED_HOSTNAME'],
  ['loopback 127.0.0.1', 'http://127.0.0.1/', 'NON_PUBLIC_ADDRESS', 'loopback'],
  ['loopback 127.0.0.1 with port', 'http://127.0.0.1:3001/api', 'NON_PUBLIC_ADDRESS', 'loopback'],
  ['loopback 127.255.255.254', 'http://127.255.255.254/', 'NON_PUBLIC_ADDRESS', 'loopback'],
  ['loopback IPv6', 'http://[::1]/', 'NON_PUBLIC_ADDRESS', 'loopback'],
  ['loopback IPv6 long form', 'http://[0:0:0:0:0:0:0:1]/', 'NON_PUBLIC_ADDRESS', 'loopback'],
  ['unspecified IPv4', 'http://0.0.0.0/', 'NON_PUBLIC_ADDRESS', 'this-network'],
  ['unspecified IPv6', 'http://[::]/', 'NON_PUBLIC_ADDRESS', 'unspecified'],
  // ---- notações alternativas de IPv4 (todas ambíguas)
  ['decimal IPv4 (127.0.0.1)', 'http://2130706433/', 'AMBIGUOUS_HOST'],
  ['hex IPv4', 'http://0x7f000001/', 'AMBIGUOUS_HOST'],
  ['hex per octet', 'http://0x7f.0x0.0x0.0x1/', 'AMBIGUOUS_HOST'],
  ['octal IPv4', 'http://0177.0.0.1/', 'AMBIGUOUS_HOST'],
  ['octal per octet', 'http://0177.0000.0000.0001/', 'AMBIGUOUS_HOST'],
  ['short form 127.1', 'http://127.1/', 'AMBIGUOUS_HOST'],
  ['short form 127.0.1', 'http://127.0.1/', 'AMBIGUOUS_HOST'],
  ['single zero', 'http://0/', 'AMBIGUOUS_HOST'],
  ['decimal for a PUBLIC address is also refused (8.8.8.8)', 'http://134744072/', 'AMBIGUOUS_HOST'],
  ['hex for a public address', 'http://0x08080808/', 'AMBIGUOUS_HOST'],
  ['mixed hex/decimal', 'http://0x7f.0.0.1/', 'AMBIGUOUS_HOST'],
  ['fullwidth dots', 'http://127。0。0。1/', 'AMBIGUOUS_HOST'],
  ['circled digits', 'http://①②⑦.0.0.1/', 'AMBIGUOUS_HOST'],
  ['fullwidth digits', 'http://１２７.０.０.１/', 'AMBIGUOUS_HOST'],
  ['IPv4 with five parts', 'http://1.2.3.4.5/', 'INVALID_URL'],
  ['IPv4 octet out of range', 'http://256.1.1.1/', 'INVALID_URL'],
  ['IPv4 with leading zeros that is also private', 'http://010.0.0.1/', 'AMBIGUOUS_HOST'],
  // ---- IPv4 privados e especiais
  ['10.0.0.0/8', 'http://10.0.0.5/', 'NON_PUBLIC_ADDRESS', 'private'],
  ['10.255.255.255', 'http://10.255.255.255/', 'NON_PUBLIC_ADDRESS', 'private'],
  ['172.16.0.0/12 low', 'http://172.16.0.1/', 'NON_PUBLIC_ADDRESS', 'private'],
  ['172.16.0.0/12 high', 'http://172.31.255.254/', 'NON_PUBLIC_ADDRESS', 'private'],
  ['172.15 is public', 'http://172.15.0.1/', 'ok'],
  ['172.32 is public', 'http://172.32.0.1/', 'ok'],
  ['192.168.0.0/16', 'http://192.168.1.1/', 'NON_PUBLIC_ADDRESS', 'private'],
  ['CGNAT 100.64.0.0/10', 'http://100.64.0.1/', 'NON_PUBLIC_ADDRESS', 'shared-address-space'],
  ['Alibaba metadata 100.100.100.200', 'http://100.100.100.200/', 'NON_PUBLIC_ADDRESS', 'shared-address-space'],
  ['100.63 is public', 'http://100.63.255.255/', 'ok'],
  ['100.128 is public', 'http://100.128.0.1/', 'ok'],
  ['link-local / cloud metadata', 'http://169.254.169.254/latest/meta-data/', 'NON_PUBLIC_ADDRESS', 'link-local'],
  ['link-local other', 'http://169.254.1.1/', 'NON_PUBLIC_ADDRESS', 'link-local'],
  ['ECS task metadata', 'http://169.254.170.2/v2/credentials', 'NON_PUBLIC_ADDRESS', 'link-local'],
  ['IETF protocol 192.0.0.0/24', 'http://192.0.0.8/', 'NON_PUBLIC_ADDRESS', 'ietf-protocol'],
  ['TEST-NET-1', 'http://192.0.2.1/', 'NON_PUBLIC_ADDRESS', 'documentation'],
  ['TEST-NET-2', 'http://198.51.100.7/', 'NON_PUBLIC_ADDRESS', 'documentation'],
  ['TEST-NET-3', 'http://203.0.113.9/', 'NON_PUBLIC_ADDRESS', 'documentation'],
  ['benchmarking 198.18.0.0/15', 'http://198.19.255.255/', 'NON_PUBLIC_ADDRESS', 'benchmarking'],
  ['6to4 relay anycast', 'http://192.88.99.1/', 'NON_PUBLIC_ADDRESS', '6to4-relay'],
  ['multicast', 'http://224.0.0.1/', 'NON_PUBLIC_ADDRESS', 'multicast'],
  ['multicast high', 'http://239.255.255.250/', 'NON_PUBLIC_ADDRESS', 'multicast'],
  ['reserved 240/4', 'http://240.0.0.1/', 'NON_PUBLIC_ADDRESS', 'reserved'],
  ['limited broadcast', 'http://255.255.255.255/', 'NON_PUBLIC_ADDRESS', 'reserved'],
  ['0.0.0.0/8 other', 'http://0.1.2.3/', 'NON_PUBLIC_ADDRESS', 'this-network'],
  // ---- IPv6 não públicos
  ['unique local fc00::/7', 'http://[fc00::1]/', 'NON_PUBLIC_ADDRESS', 'unique-local'],
  ['unique local fd00::/8', 'http://[fd12:3456:789a::1]/', 'NON_PUBLIC_ADDRESS', 'unique-local'],
  ['link-local fe80::/10', 'http://[fe80::1]/', 'NON_PUBLIC_ADDRESS', 'link-local'],
  ['link-local febf', 'http://[febf::1]/', 'NON_PUBLIC_ADDRESS', 'link-local'],
  ['site-local fec0::/10', 'http://[fec0::1]/', 'NON_PUBLIC_ADDRESS', 'site-local'],
  ['multicast ff02::1', 'http://[ff02::1]/', 'NON_PUBLIC_ADDRESS', 'multicast'],
  ['documentation 2001:db8::/32', 'http://[2001:db8::1]/', 'NON_PUBLIC_ADDRESS', 'documentation'],
  ['documentation 3fff::/20', 'http://[3fff::1]/', 'NON_PUBLIC_ADDRESS', 'documentation'],
  ['Teredo 2001::/32', 'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', 'NON_PUBLIC_ADDRESS', 'ietf-protocol'],
  ['6to4 2002::/16 embedding 127.0.0.1', 'http://[2002:7f00:1::1]/', 'NON_PUBLIC_ADDRESS', '6to4'],
  ['NAT64 64:ff9b::/96 embedding 127.0.0.1', 'http://[64:ff9b::7f00:1]/', 'NON_PUBLIC_ADDRESS', 'nat64'],
  ['NAT64 local-use', 'http://[64:ff9b:1::1]/', 'NON_PUBLIC_ADDRESS', 'nat64-local'],
  ['discard-only 100::/64', 'http://[100::1]/', 'NON_PUBLIC_ADDRESS', 'discard-only'],
  ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]/', 'NON_PUBLIC_ADDRESS', 'ipv4-mapped'],
  ['IPv4-mapped loopback (hex form)', 'http://[::ffff:7f00:1]/', 'NON_PUBLIC_ADDRESS', 'ipv4-mapped'],
  ['IPv4-mapped metadata', 'http://[::ffff:169.254.169.254]/', 'NON_PUBLIC_ADDRESS', 'ipv4-mapped'],
  ['IPv4-mapped PUBLIC address is refused too (ambiguous)', 'http://[::ffff:8.8.8.8]/', 'NON_PUBLIC_ADDRESS', 'ipv4-mapped'],
  ['IPv4-compatible ::127.0.0.1', 'http://[::127.0.0.1]/', 'NON_PUBLIC_ADDRESS', 'ipv4-compatible'],
  ['IPv6 outside 2000::/3 (not allocated)', 'http://[4000::1]/', 'NON_PUBLIC_ADDRESS', 'not-global-unicast'],
  ['IPv6 zone id', 'http://[fe80::1%25eth0]/', 'INVALID_HOST'],
  ['IPv6 without closing bracket', 'http://[::1/', 'INVALID_URL'],
  ['IPv6 with too many groups', 'http://[1:2:3:4:5:6:7:8:9]/', 'INVALID_URL'],
  // ---- nomes reservados / internos / ambíguos
  ['single-label host', 'http://redis/', 'AMBIGUOUS_HOST'],
  ['docker service name with port', 'http://backend:3001/api/auth/csrf', 'AMBIGUOUS_HOST'],
  ['postgres service name', 'http://postgres:5432/', 'AMBIGUOUS_HOST'],
  ['.internal', 'http://metadata.google.internal/', 'RESERVED_HOSTNAME'],
  ['.local (mDNS)', 'http://printer.local/', 'RESERVED_HOSTNAME'],
  ['.lan', 'http://router.lan/', 'RESERVED_HOSTNAME'],
  ['.home.arpa', 'http://nas.home.arpa/', 'RESERVED_HOSTNAME'],
  ['reverse DNS .in-addr.arpa', 'http://1.0.0.127.in-addr.arpa/', 'RESERVED_HOSTNAME'],
  ['.localdomain', 'http://host.localdomain/', 'RESERVED_HOSTNAME'],
  ['.intranet', 'http://wiki.intranet/', 'RESERVED_HOSTNAME'],
  ['.corp', 'http://erp.corp/', 'RESERVED_HOSTNAME'],
  ['.invalid', 'http://x.invalid/', 'RESERVED_HOSTNAME'],
  ['.test', 'http://x.test/', 'RESERVED_HOSTNAME'],
  ['.example', 'http://x.example/', 'RESERVED_HOSTNAME'],
  ['.onion', 'http://abcdefghij234567.onion/', 'RESERVED_HOSTNAME'],
  ['host.docker.internal', 'http://host.docker.internal/', 'RESERVED_HOSTNAME'],
  ['numeric TLD', 'http://example.123/', 'INVALID_URL'],
  ['empty label', 'http://a..example.com/', 'INVALID_HOST'],
  ['two trailing dots', 'http://example.com../', 'INVALID_HOST'],
  ['leading dot', 'http://.example.com/', 'INVALID_HOST'],
  ['hyphen at start of label', 'http://-a.example.com/', 'INVALID_HOST'],
  ['percent-encoded host', 'http://exa%6dple.com/', 'INVALID_HOST'],
  ['percent-encoded dot', 'http://127%2e0.0.1/', 'INVALID_HOST'],
  ['label longer than 63', `http://${'a'.repeat(64)}.example.com/`, 'INVALID_HOST'],
  ['host longer than 253', `http://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}.com/`, 'INVALID_HOST'],
  ['empty host', 'http:///path', 'INVALID_HOST'],
  ['empty host with port', 'http://:80/', 'INVALID_URL'],
  ['space in host', 'http://exa mple.com/', 'FORBIDDEN_CHARACTERS'],
  // ---- caracteres que o parser esconderia ou reinterpretaria
  ['tab inside host', 'http://exa\tmple.com/', 'FORBIDDEN_CHARACTERS'],
  ['newline before the host', 'http://\nexample.com/', 'FORBIDDEN_CHARACTERS'],
  ['CRLF injection in path', 'http://example.com/a\r\nHost: evil', 'FORBIDDEN_CHARACTERS'],
  ['NUL byte', 'http://example.com/\u0000', 'FORBIDDEN_CHARACTERS'],
  ['backslash confusion', 'http://example.com\\@127.0.0.1/', 'FORBIDDEN_CHARACTERS'],
  ['backslash instead of slash', 'http:\\\\example.com/', 'FORBIDDEN_CHARACTERS'],
  ['zero-width space in host', 'http://exa\u200bmple.com/', 'FORBIDDEN_CHARACTERS'],
  ['leading space', ' http://example.com/', 'FORBIDDEN_CHARACTERS'],
  ['trailing space', 'http://example.com/ ', 'FORBIDDEN_CHARACTERS'],
  // ---- portas
  ['port 0', 'http://example.com:0/', 'INVALID_PORT'],
  ['port 65536', 'http://example.com:65536/', 'INVALID_URL'],
  ['port 99999', 'http://example.com:99999/', 'INVALID_URL'],
  ['non-numeric port', 'http://example.com:http/', 'INVALID_URL'],
  ['negative port', 'http://example.com:-1/', 'INVALID_URL'],
  ['port 65535 is valid', 'http://example.com:65535/', 'ok'],
  ['SSH 22', 'http://example.com:22/', 'BLOCKED_PORT'],
  ['SMTP 25', 'http://example.com:25/', 'BLOCKED_PORT'],
  ['SMTP submission 587', 'http://example.com:587/', 'BLOCKED_PORT'],
  ['Redis 6379', 'http://example.com:6379/', 'BLOCKED_PORT'],
  ['Postgres 5432', 'http://example.com:5432/', 'BLOCKED_PORT'],
  ['MySQL 3306', 'http://example.com:3306/', 'BLOCKED_PORT'],
  ['MongoDB 27017', 'http://example.com:27017/', 'BLOCKED_PORT'],
  ['Memcached 11211', 'http://example.com:11211/', 'BLOCKED_PORT'],
  ['Docker API 2375', 'http://example.com:2375/', 'BLOCKED_PORT'],
  ['Elasticsearch 9200', 'http://example.com:9200/', 'BLOCKED_PORT'],
  ['RDP 3389', 'http://example.com:3389/', 'BLOCKED_PORT'],
  ['IRC 6667', 'http://example.com:6667/', 'BLOCKED_PORT'],
  ['Fetch bad port 10080', 'http://example.com:10080/', 'BLOCKED_PORT'],
  ['blocked port on a public IP', 'http://8.8.8.8:22/', 'BLOCKED_PORT'],
  ['https on port 25', 'https://example.com:25/', 'BLOCKED_PORT'],
  // ---- entradas que não são string / tamanho
  ['empty string', '', 'INVALID_INPUT'],
  ['URL too long', `http://example.com/${'a'.repeat(MAX_URL_LENGTH)}`, 'URL_TOO_LONG'],
  ['URL exactly at the limit is fine', `http://example.com/${'a'.repeat(MAX_URL_LENGTH - 'http://example.com/'.length)}`, 'ok'],
]

describe('validateDestinationUrl: vector table', () => {
  it('has at least 100 vectors', () => {
    assert.ok(urlVectors.length >= 100, `only ${urlVectors.length}`)
  })

  for (const [description, url, expected, detail] of urlVectors) {
    it(`${expected === 'ok' ? 'ALLOW' : `REJECT ${expected}`}: ${description}`, () => {
      const result = validateDestinationUrl(url)

      if (expected === 'ok') {
        assert.equal(result.allowed, true, JSON.stringify(result))
        return
      }

      assert.equal(result.allowed, false, `must be rejected: ${url}`)
      assert.equal((result as { code: string }).code, expected, JSON.stringify(result))

      if (detail) {
        assert.equal((result as { detail?: string }).detail, detail)
      }
    })
  }
})

describe('validateDestinationUrl: normalization, shape and determinism', () => {
  it('rejects non-string inputs without throwing', () => {
    for (const value of [undefined, null, 42, {}, [], true, Symbol.iterator, () => 'http://example.com']) {
      const result = validateDestinationUrl(value)
      assert.equal(result.allowed, false)
      assert.equal((result as { code: string }).code, 'INVALID_INPUT')
    }
  })

  it('normalizes an allowed URL (lowercase host, punycode, no fragment, no trailing dot) and reports the effective port', () => {
    const a = validateDestinationUrl('HTTPS://API.Example.COM./Path?x=1#frag')
    assert.ok(a.allowed)
    assert.equal(a.url, 'https://api.example.com/Path?x=1')
    assert.equal(a.hostname, 'api.example.com')
    assert.equal(a.port, 443)
    assert.equal(a.hostKind, 'name')
    assert.equal(a.ip, null)

    const b = validateDestinationUrl('http://münchen.de:8080/')
    assert.ok(b.allowed)
    assert.equal(b.hostname, 'xn--mnchen-3ya.de')
    assert.equal(b.port, 8080)

    const c = validateDestinationUrl('http://example.com/')
    assert.ok(c.allowed)
    assert.equal(c.port, 80)
  })

  it('IP literals are classified and reported (IPv4 canonical, IPv6 compressed, no brackets in hostname)', () => {
    const v4 = validateDestinationUrl('http://8.8.8.8:8080/')
    assert.ok(v4.allowed)
    assert.deepEqual([v4.hostKind, v4.hostname, v4.ip, v4.port], ['ipv4', '8.8.8.8', '8.8.8.8', 8080])

    const v6 = validateDestinationUrl('https://[2606:4700:4700:0:0:0:0:1111]/x')
    assert.ok(v6.allowed)
    assert.deepEqual([v6.hostKind, v6.hostname, v6.ip], ['ipv6', '2606:4700:4700::1111', '2606:4700:4700::1111'])
    assert.equal(v6.url, 'https://[2606:4700:4700::1111]/x')
  })

  it('is deterministic and the normalized URL is itself accepted (idempotent)', () => {
    for (const [, url, expected] of urlVectors) {
      if (expected !== 'ok') continue
      const first = validateDestinationUrl(url)
      assert.deepEqual(validateDestinationUrl(url), first)
      assert.ok(first.allowed)
      const again = validateDestinationUrl(first.url)
      assert.ok(again.allowed, first.url)
      assert.equal(again.url, first.url)
    }
  })

  it('rejection messages never echo the input (no secrets or payloads in logs/API errors)', () => {
    for (const [, url, expected] of urlVectors) {
      if (expected === 'ok') continue
      const result = validateDestinationUrl(url)
      assert.equal(result.allowed, false)
      const text = JSON.stringify(result)
      for (const piece of ['user:pass', 'pw@', '169.254', 'evil', 'passwd']) {
        if (url.includes(piece)) assert.ok(!text.includes(piece), `${expected} message leaks "${piece}"`)
      }
    }
  })

  it('syntactically valid is not the same as allowed: the plain URL parser accepts every dangerous vector', () => {
    for (const url of ['http://127.0.0.1/', 'http://169.254.169.254/', 'http://[::1]/', 'http://localhost/', 'http://10.0.0.1/', 'http://u:p@example.com/', 'http://2130706433/', 'ftp://example.com/', 'file:///etc/passwd']) {
      assert.doesNotThrow(() => new URL(url), url)
      assert.equal(validateDestinationUrl(url).allowed, false, url)
    }
  })

  it('the port policy documents its list and every blocked port is a valid port number', () => {
    assert.ok(BLOCKED_PORTS.size > 50)
    for (const port of BLOCKED_PORTS) assert.ok(Number.isInteger(port) && port >= 1 && port <= 65535)
    for (const port of [80, 443, 8080, 8443, 8000, 3000, 5000, 9000]) assert.equal(BLOCKED_PORTS.has(port), false, `${port} must stay allowed`)
    assert.ok(RESERVED_TLDS.has('localhost') && RESERVED_TLDS.has('internal'))
  })
})

type IpVector = [address: string, expectedPublic: boolean, reason: string]

const ipVectors: IpVector[] = [
  ['8.8.8.8', true, 'global'], ['1.1.1.1', true, 'global'], ['93.184.216.34', true, 'global'], ['151.101.1.69', true, 'global'],
  ['223.255.255.254', true, 'global'], ['11.0.0.1', true, 'global'], ['126.255.255.255', true, 'global'], ['128.0.0.1', true, 'global'],
  ['169.253.255.255', true, 'global'], ['169.255.0.1', true, 'global'], ['172.15.255.255', true, 'global'], ['172.32.0.0', true, 'global'],
  ['192.167.255.255', true, 'global'], ['192.169.0.1', true, 'global'], ['198.17.255.255', true, 'global'], ['198.20.0.1', true, 'global'],
  ['0.0.0.0', false, 'this-network'], ['127.0.0.1', false, 'loopback'], ['10.1.2.3', false, 'private'], ['172.20.0.2', false, 'private'],
  ['192.168.0.10', false, 'private'], ['169.254.169.254', false, 'link-local'], ['100.64.0.0', false, 'shared-address-space'],
  ['100.127.255.255', false, 'shared-address-space'], ['192.0.0.1', false, 'ietf-protocol'], ['192.0.2.255', false, 'documentation'],
  ['198.18.0.1', false, 'benchmarking'], ['224.0.0.251', false, 'multicast'], ['240.0.0.0', false, 'reserved'], ['255.255.255.255', false, 'reserved'],
  ['192.31.196.1', false, 'as112'], ['192.52.193.1', false, 'amt'], ['192.175.48.1', false, 'as112'],
  ['2606:4700:4700::1111', true, 'global'], ['2001:4860:4860::8888', true, 'global'], ['2a00:1450:4001::1', true, 'global'], ['2400:cb00::1', true, 'global'],
  ['2001:200::1', true, 'global'], ['3ffe::1', true, 'global'], ['2003::1', true, 'global'],
  ['::', false, 'unspecified'], ['::1', false, 'loopback'], ['::2', false, 'ipv4-compatible'], ['::ffff:1.2.3.4', false, 'ipv4-mapped'],
  ['::ffff:0:0', false, 'ipv4-mapped'], ['::ffff:7f00:1', false, 'ipv4-mapped'], ['0:0:0:0:0:ffff:127.0.0.1', false, 'ipv4-mapped'],
  ['64:ff9b::808:808', false, 'nat64'], ['64:ff9b:1::1', false, 'nat64-local'], ['100::', false, 'discard-only'],
  ['fc00::', false, 'unique-local'], ['fdff:ffff::1', false, 'unique-local'], ['fe80::1', false, 'link-local'], ['febf:ffff::1', false, 'link-local'],
  ['fec0::1', false, 'site-local'], ['ff00::', false, 'multicast'], ['ff0e::1', false, 'multicast'],
  ['2001::1', false, 'ietf-protocol'], ['2001:1ff::1', false, 'ietf-protocol'], ['2001:db8::', false, 'documentation'], ['2001:db8:ffff::1', false, 'documentation'],
  ['2002::1', false, '6to4'], ['3fff::1', false, 'documentation'], ['3fff:fff::1', false, 'documentation'], ['1000::1', false, 'not-global-unicast'], ['4000::1', false, 'not-global-unicast'],
  ['e000::1', false, 'not-global-unicast'],
  // 01C.2: revisão contra os registros IANA de uso especial (transição, anycast de infraestrutura, identificadores não roteáveis)
  ['2620:4f:8000::1', false, 'as112'], ['2620:4f:8001::1', true, 'global'], ['2620:4e:ffff::1', true, 'global'],
  ['2001:3::1', false, 'ietf-protocol'], ['2001:4:112::1', false, 'ietf-protocol'], ['2001:2::1', false, 'ietf-protocol'],
  ['2001:10::1', false, 'ietf-protocol'], ['2001:20::1', false, 'ietf-protocol'], ['2001:30::1', false, 'ietf-protocol'],
  ['2001:1::1', false, 'ietf-protocol'], ['2001:1ff:ffff::1', false, 'ietf-protocol'], ['2001:200::1', true, 'global'],
  ['100:0:0:1::1', false, 'not-global-unicast'], ['5f00::1', false, 'not-global-unicast'], ['64:ff9b::1', false, 'nat64'],
  ['64:ff9b::a00:1', false, 'nat64'], ['::ffff:0:0:1', false, 'not-global-unicast'], ['0:0:0:0:ffff:0:0:1', false, 'not-global-unicast'],
  ['2002:a00:1::1', false, '6to4'], ['2002:808:808::1', false, '6to4'], ['ff0e::1:2', false, 'multicast'],
  ['192.0.0.9', false, 'ietf-protocol'], ['192.0.0.10', false, 'ietf-protocol'], ['192.0.0.170', false, 'ietf-protocol'],
  ['192.0.1.1', true, 'global'], ['192.0.3.1', true, 'global'], ['192.88.98.1', true, 'global'], ['192.88.100.1', true, 'global'],
  ['233.252.0.1', false, 'multicast'], ['198.51.99.1', true, 'global'], ['198.51.101.1', true, 'global'], ['203.0.112.1', true, 'global'],
  ['203.0.114.1', true, 'global'], ['169.254.0.1', false, 'link-local'], ['0.255.255.255', false, 'this-network'], ['1.0.0.0', true, 'global'],
  // não são endereços válidos: falha fechada
  ['', false, 'invalid-address'], ['not-an-ip', false, 'invalid-address'], ['1.2.3', false, 'invalid-address'], ['1.2.3.4.5', false, 'invalid-address'],
  ['256.1.1.1', false, 'invalid-address'], ['01.2.3.4', false, 'invalid-address'], ['010.0.0.1', false, 'invalid-address'], ['0x7f.0.0.1', false, 'invalid-address'],
  ['2130706433', false, 'invalid-address'], ['127.1', false, 'invalid-address'], ['1.2.3.4/24', false, 'invalid-address'], [' 8.8.8.8', false, 'invalid-address'],
  ['8.8.8.8 ', false, 'invalid-address'], ['[::1]', false, 'invalid-address'], ['fe80::1%eth0', false, 'invalid-address'], [':::', false, 'invalid-address'],
  ['1::2::3', false, 'invalid-address'], ['12345::1', false, 'invalid-address'], ['1:2:3:4:5:6:7:8:9', false, 'invalid-address'], ['1:2:3:4:5:6:7', false, 'invalid-address'],
  ['g::1', false, 'invalid-address'], ['::1.2.3', false, 'invalid-address'], ['::256.1.1.1', false, 'invalid-address'],
]

describe('classifyIpAddress: vector table', () => {
  it('has at least 70 address vectors', () => assert.ok(ipVectors.length >= 70, `${ipVectors.length}`))

  for (const [address, expectedPublic, reason] of ipVectors) {
    it(`${expectedPublic ? 'PUBLIC ' : 'BLOCK  '} ${JSON.stringify(address)} (${reason})`, () => {
      const result = classifyIpAddress(address)
      assert.equal(result.public, expectedPublic)
      assert.equal(result.reason, reason)
      assert.equal(isPublicIpAddress(address), expectedPublic)
    })
  }

  it('non-string values are invalid, never public', () => {
    for (const value of [undefined, null, 8080, {}, [], ['8.8.8.8'], true]) assert.equal(isPublicIpAddress(value), false)
  })

  it('canonical forms: IPv6 is compressed/lowercase, IPv4-mapped collapses to its IPv4, invalid is null', () => {
    assert.equal(canonicalIpAddress('2606:4700:4700:0000:0000:0000:0000:1111'), '2606:4700:4700::1111')
    assert.equal(canonicalIpAddress('2001:DB8:0:0:1:0:0:1'), '2001:db8::1:0:0:1')
    assert.equal(canonicalIpAddress('::ffff:8.8.8.8'), '8.8.8.8')
    assert.equal(canonicalIpAddress('::ffff:808:808'), '8.8.8.8')
    assert.equal(canonicalIpAddress('8.8.8.8'), '8.8.8.8')
    assert.equal(canonicalIpAddress('nonsense'), null)
  })
})

describe('validateResolvedAddresses: DNS answers are all-or-nothing and fail closed', () => {
  it('accepts a set of public addresses (deduplicated, canonical, IPv4 + IPv6)', () => {
    const result = validateResolvedAddresses(['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946', '93.184.216.34'])
    assert.deepEqual(result, { allowed: true, addresses: ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'] })
  })

  it('rejects the WHOLE answer when any address is not public (public + private mix)', () => {
    for (const mixed of [['93.184.216.34', '127.0.0.1'], ['10.0.0.1', '93.184.216.34'], ['93.184.216.34', '2606:2800:220:1::1', 'fd00::1'], ['8.8.8.8', '169.254.169.254'], ['8.8.8.8', '::ffff:8.8.8.8']]) {
      const result = validateResolvedAddresses(mixed)
      assert.equal(result.allowed, false, mixed.join())
      assert.equal((result as { code: string }).code, 'NON_PUBLIC_ADDRESS')
    }
  })

  it('rejects empty, malformed or non-array answers (fail closed)', () => {
    assert.deepEqual(validateResolvedAddresses([]), { allowed: false, code: 'NO_ADDRESSES' })
    assert.equal(validateResolvedAddresses(['garbage']).allowed, false)
    assert.equal(validateResolvedAddresses(['8.8.8.8', 42 as unknown as string]).allowed, false)
    assert.equal(validateResolvedAddresses(undefined as unknown as string[]).allowed, false)
  })

  it('reports why (class only, no address) for non-public answers', () => {
    assert.deepEqual(validateResolvedAddresses(['10.1.1.1']), { allowed: false, code: 'NON_PUBLIC_ADDRESS', detail: 'private' })
  })
})

describe('isApprovedRemoteAddress: what the connector will compare against the real socket address', () => {
  const approved = ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']

  it('matches exactly, ignoring textual form and the ::ffff: prefix a dual-stack socket reports', () => {
    assert.equal(isApprovedRemoteAddress(approved, '93.184.216.34'), true)
    assert.equal(isApprovedRemoteAddress(approved, '::ffff:93.184.216.34'), true)
    assert.equal(isApprovedRemoteAddress(approved, '2606:2800:0220:0001:0248:1893:25C8:1946'), true)
  })

  it('refuses any other address, malformed values and empty approvals', () => {
    assert.equal(isApprovedRemoteAddress(approved, '127.0.0.1'), false)
    assert.equal(isApprovedRemoteAddress(approved, '93.184.216.35'), false)
    assert.equal(isApprovedRemoteAddress(approved, undefined), false)
    assert.equal(isApprovedRemoteAddress(approved, ''), false)
    assert.equal(isApprovedRemoteAddress([], '93.184.216.34'), false)
  })
})
