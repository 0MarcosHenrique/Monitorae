import { z } from 'zod'
import { validateDestinationUrl } from '../security/destinationPolicy'
import { HEADER_NAME, HEADER_VALUE_FORBIDDEN, isForbiddenHeaderName } from '../security/headerPolicy'
import { LIMITS } from '../security/limits'

/**
 * Validação de entrada (API). É COMPLEMENTAR à proteção SSRF em tempo de execução (conector): aqui só há análise
 * léxica, sem DNS; o DNS e o endereço realmente conectado são validados a cada check. As mensagens nunca repetem
 * o valor recebido (URL, valores de header, body), só a regra violada. O `params.code` alimenta o inventário.
 */

const urlSchema = z
  .string()
  .min(1)
  .max(LIMITS.maxUrlLength, `URL must have at most ${LIMITS.maxUrlLength} characters`)
  .superRefine((value, ctx) => {
    const result = validateDestinationUrl(value)

    if (!result.allowed) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `URL not allowed: ${result.message}`, params: { code: `URL_${result.code}` } })
    }
  })

const headersSchema = z.record(z.string()).superRefine((headers, ctx) => {
  const entries = Object.entries(headers)
  const issue = (message: string, code: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, params: { code } })

  if (entries.length > LIMITS.maxHeaders) {
    return issue(`At most ${LIMITS.maxHeaders} headers are allowed`, 'HEADERS_TOO_MANY')
  }

  let total = 0
  const seen = new Set<string>()

  for (const [name, value] of entries) {
    total += Buffer.byteLength(name) + Buffer.byteLength(value)

    if (name.length > LIMITS.maxHeaderNameLength || !HEADER_NAME.test(name)) {
      issue('A header name is invalid', 'HEADER_NAME_INVALID')
    } else if (isForbiddenHeaderName(name)) {
      issue(`Header "${name}" is not allowed`, 'HEADER_FORBIDDEN')
    } else if (seen.has(name.toLowerCase())) {
      issue('Duplicate header names are not allowed', 'HEADER_DUPLICATE')
    }

    seen.add(name.toLowerCase())

    if (value.length > LIMITS.maxHeaderValueLength || HEADER_VALUE_FORBIDDEN.test(value)) {
      issue('A header value is invalid or too long', 'HEADER_VALUE_INVALID')
    }
  }

  if (total > LIMITS.maxHeadersTotalBytes) {
    issue(`Headers must total at most ${LIMITS.maxHeadersTotalBytes} bytes`, 'HEADERS_TOO_LARGE')
  }
})

const bodySchema = z.record(z.any()).superRefine((body, ctx) => {
  if (Buffer.byteLength(JSON.stringify(body)) > LIMITS.maxBodyBytes) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Body must be at most ${LIMITS.maxBodyBytes} bytes`, params: { code: 'BODY_TOO_LARGE' } })
  }
})

export const createEndpointSchema = z.object({
  name: z.string().min(3).max(LIMITS.maxNameLength),
  url: urlSchema,
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']).default('GET'),
  headers: headersSchema.optional(),
  body: bodySchema.optional(),
  expectedStatus: z.array(z.number().int().min(100).max(599)).min(1).max(LIMITS.maxExpectedStatuses).default([200]),
  interval: z.number().int().min(LIMITS.minIntervalSeconds).max(LIMITS.maxIntervalSeconds).default(60),
  timeout: z.number().int().min(LIMITS.minTimeoutMs).max(LIMITS.maxTimeoutMs).default(10000),
  expectedBodyContains: z.string().max(LIMITS.maxExpectedBodyContains).optional(),
})

export const updateEndpointSchema = createEndpointSchema.partial()

export const endpointIdParamsSchema = z.object({
  id: z.string().uuid(),
})
