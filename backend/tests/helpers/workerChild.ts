/** Processo filho dos testes: sobe o worker real do Monitorae com o conector HTTP de teste. Não é código de produção. */
import { mock } from 'node:test'
import { outboundHttp } from '../../src/security/outboundHttp'
import { makeTestOutbound } from './publicDestinations'

const { client } = makeTestOutbound({ 'public.example.com': ['127.0.0.1'] })

mock.method(outboundHttp, 'request', client.request)

import('../../src/workers/healthCheckProcessor').then(async (processor) => {
  await processor.healthCheckWorker.waitUntilReady()
  console.log('WORKER_READY', process.pid)
  setInterval(() => undefined, 1000)
})
