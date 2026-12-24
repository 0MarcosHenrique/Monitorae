/**
 * Guarda estática (NÃO é teste de navegador): o código-fonte do frontend não pode voltar a
 * guardar credenciais em JavaScript nem enviar Bearer. Comportamentos reais de cookie/SameSite
 * em navegador são validados manualmente (docs/manual-browser-validation.md).
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, it } from 'node:test'

const frontendSrc = path.resolve(__dirname, '..', '..', 'frontend', 'src')

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name)

    return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(name) ? [full] : []
  })

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

const files = walk(frontendSrc).map((file) => ({ rel: path.relative(frontendSrc, file).replace(/\\/g, '/'), text: stripComments(readFileSync(file, 'utf8')) }))

describe('frontend does not handle credentials in JavaScript', () => {
  it('has source files to inspect', () => {
    assert.ok(files.length > 5)
  })

  it('never uses Authorization/Bearer headers or the old token helpers', () => {
    for (const { rel, text } of files) {
      assert.doesNotMatch(text, /Bearer\s|['"`]Authorization['"`]|getAuthHeaders|getAuthToken|setAuthToken|clearAuthToken|authTokenKey/, rel)
    }

    assert.equal(files.some((file) => file.rel === 'lib/authToken.ts'), false)
  })

  it('never uses sessionStorage, and localStorage only for the theme (plus the legacy token cleanup)', () => {
    for (const { rel, text } of files) {
      assert.doesNotMatch(text, /sessionStorage/, rel)

      const usages = text.match(/localStorage\.\w+\([^)]*\)/g) ?? []

      if (rel === 'components/ThemeToggle.tsx') continue

      for (const usage of usages) {
        assert.match(usage, /^localStorage\.removeItem\('monitorae\.authToken'\)$/, `${rel}: ${usage}`)
      }
    }
  })

  it('every request goes through apiFetch with credentials; no direct fetch outside lib/api.ts', () => {
    for (const { rel, text } of files) {
      if (rel === 'lib/api.ts') {
        assert.match(text, /credentials:\s*'include'/)
        continue
      }

      assert.doesNotMatch(text, /\bfetch\(/, rel)
    }
  })

  it('keeps cookies, session ids and CSRF tokens out of readable browser state', () => {
    for (const { rel, text } of files) {
      assert.doesNotMatch(text, /document\.cookie/, rel)
    }
  })
})
