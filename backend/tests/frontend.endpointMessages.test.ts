/**
 * 01C.9 — mensagem de criação de monitor: agendamento confirmado x pendente.
 * O módulo do frontend é uma função pura; o teste o transpila (typescript, como no teste de navegador) e executa o
 * código REAL do frontend, sem cópia. O teste de interface com o app Next.js real foi feito à parte (relatório 01C.9).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'
import ts from 'typescript'

const source = readFileSync(path.resolve(__dirname, '..', '..', 'frontend', 'src', 'lib', 'endpointMessages.ts'), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const module_ = { exports: {} as Record<string, unknown> }

new Function('module', 'exports', outputText)(module_, module_.exports)

const { creationSuccessMessage, SCHEDULED_MESSAGE, SCHEDULING_PENDING_MESSAGE } = module_.exports as {
  creationSuccessMessage: (body: unknown) => string
  SCHEDULED_MESSAGE: string
  SCHEDULING_PENDING_MESSAGE: string
}

describe('creation message: scheduled vs pending (01C.9)', () => {
  it('saved and scheduled: the normal confirmation', () => {
    assert.equal(creationSuccessMessage({ success: true, data: { id: 'x' } }), SCHEDULED_MESSAGE)
    assert.equal(SCHEDULED_MESSAGE, 'Endpoint created and scheduled.')
  })

  it('saved with meta.scheduling = "pending": says it was saved, that scheduling will be retried automatically, and never claims it is scheduled', () => {
    const message = creationSuccessMessage({ success: true, data: { id: 'x' }, meta: { scheduling: 'pending' } })

    assert.equal(message, SCHEDULING_PENDING_MESSAGE)
    assert.match(message, /saved/i)
    assert.match(message, /retry it automatically/i)
    assert.doesNotMatch(message, /created and scheduled/i)
    assert.doesNotMatch(message, /fail|error|could not/i, 'not presented as a failure: the monitor was persisted')
  })

  it('unknown or absent meta falls back to the normal confirmation (the contract is unchanged)', () => {
    for (const body of [undefined, null, {}, { meta: {} }, { meta: { scheduling: 'something-else' } }]) {
      assert.equal(creationSuccessMessage(body), SCHEDULED_MESSAGE)
    }
  })
})
