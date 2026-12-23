import { ConfigError, loadConfig } from './env'

/**
 * Carrega e valida a configuração no momento do import. Este módulo precisa ser
 * o PRIMEIRO import de server.ts: se a configuração for inválida o processo
 * encerra aqui, antes de abrir portas ou iniciar workers e schedulers.
 */
const load = () => {
  try {
    return loadConfig(process.env)
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`[CONFIG] ${error.message}`)
      console.error('[CONFIG] See .env.example for the required settings. The server was not started.')
      process.exit(1)
    }

    throw error
  }
}

export const config = load()
