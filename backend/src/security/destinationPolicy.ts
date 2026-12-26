/**
 * Política de destinos de saída (SSRF) — Prompt 01C.1.
 *
 * Módulo PURO: sem rede, sem DNS, sem I/O, sem dependências, determinístico. Decide apenas
 *   (a) se uma URL fornecida pelo usuário é um destino aceitável (esquema, credenciais, host, porta) e
 *   (b) se um endereço IP (literal ou devolvido pelo DNS) é globalmente roteável (público).
 * Ele NÃO conecta em nada: a garantia de que a conexão efetiva usa um IP aprovado é do conector protegido
 * (01C.2, ver docs/ssrf-destination-policy.md). Validar a URL aqui nunca substitui validar o endereço no momento
 * da conexão, porque um nome público pode resolver para um IP privado (e mudar entre a validação e a conexão).
 *
 * Princípios: lista de PERMISSÃO para IPs (só unicast global conhecido passa), falha fechada (qualquer coisa que
 * não possa ser classificada com certeza é recusada), nenhuma flag para liberar redes privadas.
 */

export type RejectionCode =
  | 'INVALID_INPUT'
  | 'URL_TOO_LONG'
  | 'FORBIDDEN_CHARACTERS'
  | 'INVALID_URL'
  | 'UNSUPPORTED_PROTOCOL'
  | 'CREDENTIALS_NOT_ALLOWED'
  | 'INVALID_HOST'
  | 'AMBIGUOUS_HOST'
  | 'RESERVED_HOSTNAME'
  | 'NON_PUBLIC_ADDRESS'
  | 'INVALID_PORT'
  | 'BLOCKED_PORT'
  | 'NO_ADDRESSES'

export type HostKind = 'name' | 'ipv4' | 'ipv6'

export type DestinationAllowed = {
  allowed: true
  /** URL normalizada (host em minúsculas/punycode, sem fragmento, sem ponto final). */
  url: string
  protocol: 'http:' | 'https:'
  /** Host normalizado; IPv6 sem colchetes. */
  hostname: string
  hostKind: HostKind
  /** Porta efetiva (a padrão do esquema quando omitida). */
  port: number
  /** Preenchido quando o host é um IP literal já classificado como público. */
  ip: string | null
}

export type DestinationRejected = {
  allowed: false
  code: RejectionCode
  /** Texto curto e seguro (sem eco da entrada completa). */
  message: string
  /** Classe do endereço quando a recusa é por endereço não público (ex.: 'loopback', 'private'). */
  detail?: string
}

export type DestinationResult = DestinationAllowed | DestinationRejected

export const MAX_URL_LENGTH = 2048
const MAX_HOSTNAME_LENGTH = 253
const MAX_LABEL_LENGTH = 63

// ------------------------------------------------------------------------------------------------ portas
/**
 * Portas recusadas. Justificativa: (1) lista "bad ports" da especificação WHATWG Fetch — portas de protocolos que
 * NÃO são HTTP (SMTP, IMAP, FTP, SSH, IRC, DNS, SIP…) e que historicamente permitem ataques cross-protocol com um
 * pedido HTTP (um monitor apontando para smtp.exemplo.com:25 vira um canal de envio/varredura contra terceiros);
 * (2) portas padrão de bancos de dados, caches e administração (Docker, etcd, RDP, VNC, WinRM, Redis, Postgres…), que
 * não são serviços HTTP públicos legítimos. Qualquer outra porta 1–65535 é aceita (8080, 8443, 3000, 5000… são
 * usados por APIs públicas reais). Impacto: um monitor legítimo numa dessas portas é recusado com BLOCKED_PORT.
 */
export const BLOCKED_PORTS: ReadonlySet<number> = new Set([
  // WHATWG Fetch "bad ports"
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
  // bancos de dados, caches, orquestração e acesso remoto
  1433, 1521, 2375, 2376, 2379, 2380, 3306, 3389, 5432, 5900, 5985, 5986, 6379, 9042, 9092, 9200, 9300, 11211, 27017,
])

// ------------------------------------------------------------------------------------------------ nomes de host
/**
 * Último rótulo reservado ou de uso interno: nunca devem aparecer num monitor público (RFC 2606/6761/6762/7686 e
 * sufixos comuns de redes internas). Nomes sem ponto (ex.: `redis`, `backend`) são recusados à parte (AMBIGUOUS_HOST).
 */
export const RESERVED_TLDS: ReadonlySet<string> = new Set([
  'localhost', 'local', 'localdomain', 'internal', 'intranet', 'lan', 'home', 'corp', 'private', 'invalid', 'test',
  'example', 'onion', 'arpa',
])

// ------------------------------------------------------------------------------------------------ IP
type Cidr4 = { base: number; bits: number; reason: string }

const ip4 = (a: number, b: number, c: number, d: number) => (((a << 24) | (b << 16) | (c << 8) | d) >>> 0)

/** Registro IANA de endereços IPv4 de uso especial. Tudo que não é "globalmente alcançável" fica aqui (conservador). */
const IPV4_BLOCKS: readonly Cidr4[] = [
  { base: ip4(0, 0, 0, 0), bits: 8, reason: 'this-network' },
  { base: ip4(10, 0, 0, 0), bits: 8, reason: 'private' },
  { base: ip4(100, 64, 0, 0), bits: 10, reason: 'shared-address-space' }, // CGNAT (inclui 100.100.100.200, metadata Alibaba)
  { base: ip4(127, 0, 0, 0), bits: 8, reason: 'loopback' },
  { base: ip4(169, 254, 0, 0), bits: 16, reason: 'link-local' }, // inclui 169.254.169.254 (metadata)
  { base: ip4(172, 16, 0, 0), bits: 12, reason: 'private' },
  { base: ip4(192, 0, 0, 0), bits: 24, reason: 'ietf-protocol' },
  { base: ip4(192, 0, 2, 0), bits: 24, reason: 'documentation' },
  { base: ip4(192, 31, 196, 0), bits: 24, reason: 'as112' },
  { base: ip4(192, 52, 193, 0), bits: 24, reason: 'amt' },
  { base: ip4(192, 88, 99, 0), bits: 24, reason: '6to4-relay' },
  { base: ip4(192, 168, 0, 0), bits: 16, reason: 'private' },
  { base: ip4(192, 175, 48, 0), bits: 24, reason: 'as112' },
  { base: ip4(198, 18, 0, 0), bits: 15, reason: 'benchmarking' },
  { base: ip4(198, 51, 100, 0), bits: 24, reason: 'documentation' },
  { base: ip4(203, 0, 113, 0), bits: 24, reason: 'documentation' },
  { base: ip4(224, 0, 0, 0), bits: 4, reason: 'multicast' },
  { base: ip4(240, 0, 0, 0), bits: 4, reason: 'reserved' }, // inclui 255.255.255.255
]

export type IpClassification =
  | { family: 4 | 6; canonical: string; public: true; reason: 'global' }
  | { family: 4 | 6; canonical: string; public: false; reason: string }
  | { family: null; canonical: null; public: false; reason: 'invalid-address' }

/** Octetos de um IPv4 em notação ESTRITA a.b.c.d (sem zeros à esquerda, sem formas curtas/hex/octal/decimal). */
const parseIPv4Strict = (text: string): number[] | null => {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)

  if (!match) {
    return null
  }

  const octets: number[] = []

  for (let index = 1; index <= 4; index++) {
    const part = match[index]

    if (part.length > 1 && part.startsWith('0')) {
      return null // 010.0.0.1 é ambíguo (octal em alguns parsers)
    }

    const value = Number(part)

    if (value > 255) {
      return null
    }

    octets.push(value)
  }

  return octets
}

/** 16 bytes de um IPv6 textual (aceita `::` e cauda IPv4 embutida). Zona (%) e colchetes não são aceitos. */
const parseIPv6 = (text: string): number[] | null => {
  if (text.length < 2 || text.length > 45 || !/^[0-9a-fA-F:.]+$/.test(text)) {
    return null
  }

  let groups = text
  let tail: number[] = []

  const lastColon = text.lastIndexOf(':')
  const maybeV4 = text.slice(lastColon + 1)

  if (maybeV4.includes('.')) {
    const octets = parseIPv4Strict(maybeV4)

    if (!octets) {
      return null
    }

    tail = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]]
    groups = text.slice(0, lastColon + 1) // mantém o ':' final para o split abaixo
    groups = groups.endsWith('::') ? groups : groups.slice(0, -1)
  }

  const halves = groups.split('::')

  if (halves.length > 2) {
    return null
  }

  const parse = (part: string): number[] | null => {
    if (part === '') {
      return []
    }

    const out: number[] = []

    for (const group of part.split(':')) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) {
        return null
      }

      out.push(parseInt(group, 16))
    }

    return out
  }

  const head = parse(halves[0])
  const rest = halves.length === 2 ? parse(halves[1]) : []

  if (!head || !rest) {
    return null
  }

  const known = head.length + rest.length + tail.length

  if (halves.length === 1) {
    if (known !== 8) {
      return null
    }
  } else if (known > 7) {
    return null // '::' precisa representar pelo menos um grupo
  }

  const words = [...head, ...new Array<number>(halves.length === 2 ? 8 - known : 0).fill(0), ...rest, ...tail]

  if (words.length !== 8) {
    return null
  }

  const bytes: number[] = []

  for (const word of words) {
    bytes.push(word >> 8, word & 0xff)
  }

  return bytes
}

const formatIPv6 = (bytes: readonly number[]): string => {
  const words: number[] = []

  for (let index = 0; index < 16; index += 2) {
    words.push((bytes[index] << 8) | bytes[index + 1])
  }

  // Maior sequência de zeros (>= 2 grupos) vira '::' (RFC 5952).
  let bestStart = -1
  let bestLength = 0

  for (let start = 0; start < 8; ) {
    if (words[start] !== 0) {
      start++
      continue
    }

    let end = start

    while (end < 8 && words[end] === 0) {
      end++
    }

    if (end - start > bestLength) {
      bestStart = start
      bestLength = end - start
    }

    start = end
  }

  const text = (list: number[]) => list.map((word) => word.toString(16)).join(':')

  if (bestLength < 2) {
    return text(words)
  }

  return `${text(words.slice(0, bestStart))}::${text(words.slice(bestStart + bestLength))}`
}

const prefixMatches = (bytes: readonly number[], prefix: readonly number[], bits: number) => {
  for (let bit = 0; bit < bits; bit += 8) {
    const remaining = Math.min(8, bits - bit)
    const mask = (0xff << (8 - remaining)) & 0xff

    if (((bytes[bit / 8] ?? 0) & mask) !== ((prefix[bit / 8] ?? 0) & mask)) {
      return false
    }
  }

  return true
}

const v6 = (...words: number[]) => words.flatMap((word) => [word >> 8, word & 0xff])

/**
 * Classifica um endereço IP textual (estrito). Só é PÚBLICO: IPv4 fora de todos os blocos especiais e IPv6 dentro de
 * 2000::/3 (unicast global) fora dos blocos especiais. IPv6 mapeado em IPv4 (::ffff:a.b.c.d) é sempre recusado: a
 * forma é ambígua (o sistema operacional conecta no IPv4 embutido) e nenhum DNS legítimo a devolve para um monitor.
 */
export const classifyIpAddress = (address: unknown): IpClassification => {
  const invalid: IpClassification = { family: null, canonical: null, public: false, reason: 'invalid-address' }

  if (typeof address !== 'string' || address.length === 0) {
    return invalid
  }

  const octets = parseIPv4Strict(address)

  if (octets) {
    const value = ip4(octets[0], octets[1], octets[2], octets[3])
    const canonical = octets.join('.')

    for (const block of IPV4_BLOCKS) {
      const mask = block.bits === 0 ? 0 : (0xffffffff << (32 - block.bits)) >>> 0

      if (((value & mask) >>> 0) === ((block.base & mask) >>> 0)) {
        return { family: 4, canonical, public: false, reason: block.reason }
      }
    }

    return { family: 4, canonical, public: true, reason: 'global' }
  }

  const bytes = parseIPv6(address)

  if (!bytes) {
    return invalid
  }

  const canonical = formatIPv6(bytes)
  const blocked = (reason: string): IpClassification => ({ family: 6, canonical, public: false, reason })

  if (prefixMatches(bytes, v6(0, 0, 0, 0, 0, 0xffff), 96)) {
    return blocked('ipv4-mapped')
  }

  if (prefixMatches(bytes, v6(0, 0, 0, 0, 0, 0), 96)) {
    // ::/128 (não especificado), ::1/128 (loopback) e o antigo "IPv4-compatível" ::a.b.c.d
    if (bytes.slice(0, 15).every((byte) => byte === 0)) {
      return blocked(bytes[15] === 1 ? 'loopback' : bytes[15] === 0 ? 'unspecified' : 'ipv4-compatible')
    }

    return blocked('ipv4-compatible')
  }

  if (prefixMatches(bytes, v6(0xfc00), 7)) return blocked('unique-local')
  if (prefixMatches(bytes, v6(0xfe80), 10)) return blocked('link-local')
  if (prefixMatches(bytes, v6(0xfec0), 10)) return blocked('site-local')
  if (prefixMatches(bytes, v6(0xff00), 8)) return blocked('multicast')
  if (prefixMatches(bytes, v6(0x64, 0xff9b), 96)) return blocked('nat64')
  if (prefixMatches(bytes, v6(0x64, 0xff9b, 1), 48)) return blocked('nat64-local')
  if (prefixMatches(bytes, v6(0x100), 64)) return blocked('discard-only')

  // Lista de permissão: só 2000::/3 (unicast global) pode ser público; todo o resto é reservado/não alocado.
  if (!prefixMatches(bytes, v6(0x2000), 3)) {
    return blocked('not-global-unicast')
  }

  if (prefixMatches(bytes, v6(0x2001, 0xdb8), 32)) return blocked('documentation')
  if (prefixMatches(bytes, v6(0x2001), 23)) return blocked('ietf-protocol') // inclui Teredo 2001::/32, ORCHID, benchmarking
  if (prefixMatches(bytes, v6(0x2002), 16)) return blocked('6to4')
  if (prefixMatches(bytes, v6(0x3fff), 20)) return blocked('documentation')
  // AS112 de delegação direta (RFC 7534/7535): par IPv6 de 192.175.48.0/24, já bloqueado em IPv4 (consistência).
  if (prefixMatches(bytes, v6(0x2620, 0x4f, 0x8000), 48)) return blocked('as112')

  return { family: 6, canonical, public: true, reason: 'global' }
}

export const isPublicIpAddress = (address: unknown): boolean => classifyIpAddress(address).public

/** Forma canônica de um IP (IPv4 pontuado; IPv6 comprimido minúsculo; v4-mapped vira o IPv4), ou null se inválido. */
export const canonicalIpAddress = (address: unknown): string | null => {
  const classification = classifyIpAddress(address)

  if (classification.canonical === null) {
    return null
  }

  if (classification.reason === 'ipv4-mapped') {
    const bytes = parseIPv6(address as string)

    return bytes ? bytes.slice(12).join('.') : null
  }

  return classification.canonical
}

/**
 * Para o conector (01C.2): o endereço remoto REAL do socket pertence ao conjunto aprovado? Compara formas canônicas e
 * trata o `::ffff:a.b.c.d` que o Node reporta para sockets IPv4 em pilha dupla.
 */
export const isApprovedRemoteAddress = (approved: readonly string[], remote: unknown): boolean => {
  const target = canonicalIpAddress(remote)

  if (target === null) {
    return false
  }

  return approved.some((address) => canonicalIpAddress(address) === target)
}

export type ResolvedAddressesResult =
  | { allowed: true; addresses: string[] }
  | { allowed: false; code: 'NO_ADDRESSES' | 'NON_PUBLIC_ADDRESS'; detail?: string }

/**
 * Valida TODOS os endereços devolvidos pelo DNS. Tudo ou nada: se um único endereço não for público, o nome é
 * recusado (um atacante controla o DNS do próprio domínio e pode misturar IPs públicos e privados). Lista vazia ou
 * valor ilegível = recusa (falha fechada). Devolve os endereços canônicos, sem duplicatas.
 */
export const validateResolvedAddresses = (addresses: readonly unknown[]): ResolvedAddressesResult => {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    return { allowed: false, code: 'NO_ADDRESSES' }
  }

  const approved = new Set<string>()

  for (const address of addresses) {
    const classification = classifyIpAddress(address)

    if (!classification.public) {
      return { allowed: false, code: 'NON_PUBLIC_ADDRESS', detail: classification.reason }
    }

    approved.add(classification.canonical)
  }

  return { allowed: true, addresses: [...approved] }
}

// ------------------------------------------------------------------------------------------------ URL
const reject = (code: RejectionCode, message: string, detail?: string): DestinationRejected => ({ allowed: false, code, message, ...(detail ? { detail } : {}) })

/** Texto do host exatamente como o usuário o escreveu (antes de qualquer normalização do parser de URL). */
const rawHostOf = (authority: string): string => {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']')

    return end === -1 ? authority : authority.slice(0, end + 1)
  }

  const colon = authority.lastIndexOf(':')

  return colon === -1 ? authority : authority.slice(0, colon)
}

const validateHostName = (hostname: string): DestinationRejected | null => {
  // Um único ponto final (FQDN absoluto) é normalizado antes; mais de um é inválido.
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) {
    return reject('INVALID_HOST', 'The host name is empty or too long.')
  }

  const labels = hostname.split('.')

  if (labels.some((label) => label.length === 0)) {
    return reject('INVALID_HOST', 'The host name has an empty label.')
  }

  for (const label of labels) {
    if (label.length > MAX_LABEL_LENGTH || !/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?$/.test(label)) {
      return reject('INVALID_HOST', 'The host name has an invalid label.')
    }
  }

  if (labels.length < 2) {
    return reject('AMBIGUOUS_HOST', 'Single-label host names are not allowed; use a fully qualified public domain name.')
  }

  const tld = labels[labels.length - 1]

  if (/^\d+$/.test(tld)) {
    return reject('AMBIGUOUS_HOST', 'A host name cannot end in a numeric label.')
  }

  if (RESERVED_TLDS.has(tld)) {
    return reject('RESERVED_HOSTNAME', 'This host name is reserved or internal.', tld)
  }

  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld)) {
    return reject('INVALID_HOST', 'The top-level label is not valid.')
  }

  return null
}

/**
 * Valida e normaliza uma URL de monitor. Aceita apenas http/https, sem credenciais, com host público (nome FQDN
 * legítimo ou IP literal público canônico) e porta permitida. Uma URL sintaticamente válida NÃO é, por isso só, um
 * destino permitido; e um nome aprovado aqui ainda precisa ter TODOS os IPs resolvidos validados na conexão.
 */
export const validateDestinationUrl = (input: unknown): DestinationResult => {
  if (typeof input !== 'string' || input.length === 0) {
    return reject('INVALID_INPUT', 'A URL is required.')
  }

  if (input.length > MAX_URL_LENGTH) {
    return reject('URL_TOO_LONG', `The URL is longer than ${MAX_URL_LENGTH} characters.`)
  }

  // O parser de URL remove silenciosamente tab/CR/LF e aceita '\' como '/': ambos servem para esconder o destino real.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(input) || /[\u2028\u2029\u200b-\u200f\u2060\ufeff]/.test(input)) {
    return reject('FORBIDDEN_CHARACTERS', 'The URL contains whitespace, control or invisible characters.')
  }

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):(\/\/)?/.exec(input)

  if (!schemeMatch) {
    return reject('INVALID_URL', 'The URL must start with http:// or https://.')
  }

  const scheme = schemeMatch[1].toLowerCase()

  if (scheme !== 'http' && scheme !== 'https') {
    return reject('UNSUPPORTED_PROTOCOL', 'Only http and https URLs are allowed.')
  }

  if (!schemeMatch[2]) {
    return reject('INVALID_URL', 'The URL must contain "//" after the scheme.')
  }

  const afterScheme = input.slice(schemeMatch[0].length)
  const authority = afterScheme.split(/[/?#]/, 1)[0]

  if (authority.length === 0) {
    return reject('INVALID_HOST', 'The URL has no host.')
  }

  if (authority.includes('@')) {
    return reject('CREDENTIALS_NOT_ALLOWED', 'Credentials in the URL are not allowed.')
  }

  const rawHost = rawHostOf(authority)

  // O parser decodifica %xx dentro do host (exa%6dple.com -> example.com): ambíguo.
  if (rawHost.includes('%')) {
    return reject('INVALID_HOST', 'The host must not contain percent-encoding.')
  }

  let url: URL

  try {
    url = new URL(input)
  } catch {
    return reject('INVALID_URL', 'The URL is not valid.')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return reject('UNSUPPORTED_PROTOCOL', 'Only http and https URLs are allowed.')
  }

  if (url.username !== '' || url.password !== '') {
    return reject('CREDENTIALS_NOT_ALLOWED', 'Credentials in the URL are not allowed.')
  }

  const protocol = url.protocol
  let hostname = url.hostname
  let hostKind: HostKind
  let ip: string | null = null

  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostKind = 'ipv6'
    hostname = hostname.slice(1, -1)

    const classification = classifyIpAddress(hostname)

    if (!classification.public) {
      return reject(
        classification.reason === 'invalid-address' ? 'INVALID_HOST' : 'NON_PUBLIC_ADDRESS',
        'The destination address is not a public address.',
        classification.reason,
      )
    }

    hostname = classification.canonical
    ip = classification.canonical
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    hostKind = 'ipv4'

    // O parser converte decimal/octal/hex/formas curtas e dígitos Unicode para a/b/c/d. Aceitar só a forma canônica
    // escrita pelo usuário elimina qualquer dúvida sobre "qual IP é esse".
    if (rawHost !== hostname) {
      return reject('AMBIGUOUS_HOST', 'IP addresses must be written in standard dotted-decimal notation.')
    }

    const classification = classifyIpAddress(hostname)

    if (!classification.public) {
      return reject(
        classification.reason === 'invalid-address' ? 'INVALID_HOST' : 'NON_PUBLIC_ADDRESS',
        'The destination address is not a public address.',
        classification.reason,
      )
    }

    ip = classification.canonical
  } else {
    hostKind = 'name'

    // Um único ponto final é equivalente; o resto é normalizado para a forma sem ele.
    if (hostname.endsWith('.')) {
      hostname = hostname.slice(0, -1)
    }

    // Um nome cujo texto original era um IP em outra notação não é um nome.
    const failure = validateHostName(hostname)

    if (failure) {
      return failure
    }
  }

  const port = url.port === '' ? (protocol === 'https:' ? 443 : 80) : Number(url.port)

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return reject('INVALID_PORT', 'The port must be between 1 and 65535.')
  }

  if (BLOCKED_PORTS.has(port)) {
    return reject('BLOCKED_PORT', 'This port is not allowed for monitors.', String(port))
  }

  const normalized = new URL(url.href)

  normalized.hash = ''
  normalized.hostname = hostKind === 'ipv6' ? `[${hostname}]` : hostname

  return {
    allowed: true,
    url: normalized.href,
    protocol,
    hostname,
    hostKind,
    port,
    ip,
  }
}
