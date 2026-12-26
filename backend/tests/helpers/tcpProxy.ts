/**
 * Proxy TCP de teste (loopback) entre o ioredis e um Redis DESCARTÁVEL, para provocar falhas de transporte reais:
 * - 'drop-before': a conexão é derrubada antes do comando chegar ao Redis (nada executa);
 * - 'drop-after': o comando chega e EXECUTA no Redis, mas a resposta é descartada e a conexão cai;
 * - 'delay': o comando executa, mas toda a saída do Redis (naquela conexão) fica retida por `ms` (a ordem é preservada).
 * Cada gatilho vale para UM comando (o primeiro EVALSHA/EVAL/SET que passar) e depois o proxy volta a repassar.
 */
import net from 'node:net'

export type ProxyFault = { kind: 'drop-before' | 'drop-after' | 'delay'; ms?: number; match?: RegExp }

export type TcpProxy = {
  port: number
  arm: (fault: ProxyFault) => void
  fired: () => number
  /** Derruba as conexões abertas (o ioredis reconecta e reenvia os comandos pendentes). */
  killConnections: () => void
  close: () => Promise<void>
}

export const startTcpProxy = async (targetPort: number): Promise<TcpProxy> => {
  let armed: ProxyFault | null = null
  let firedCount = 0
  const sockets = new Set<net.Socket>()

  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1')
    sockets.add(client)
    sockets.add(upstream)

    let dropReply = false
    let holdUntil = 0
    let queue: Buffer[] = []
    let timer: NodeJS.Timeout | null = null

    const flush = () => {
      timer = null
      for (const chunk of queue) client.write(chunk)
      queue = []
    }

    client.on('data', (chunk) => {
      const text = chunk.toString('latin1').toLowerCase()
      const fault = armed

      if (fault && (fault.match ?? /evalsha|eval\r|\r\nset\r/).test(text)) {
        armed = null
        firedCount++

        if (fault.kind === 'drop-before') {
          client.destroy()
          upstream.destroy()
          return
        }

        if (fault.kind === 'drop-after') {
          dropReply = true
        } else {
          holdUntil = Date.now() + (fault.ms ?? 0)
        }
      }

      upstream.write(chunk)
    })

    upstream.on('data', (chunk) => {
      if (dropReply) {
        client.destroy()
        upstream.destroy()
        return
      }

      if (holdUntil > Date.now() || queue.length) {
        queue.push(chunk)

        if (!timer) {
          timer = setTimeout(flush, Math.max(0, holdUntil - Date.now()))
        }

        return
      }

      client.write(chunk)
    })

    const closeBoth = () => {
      if (timer) clearTimeout(timer)
      client.destroy()
      upstream.destroy()
      sockets.delete(client)
      sockets.delete(upstream)
    }

    client.on('error', closeBoth)
    upstream.on('error', closeBoth)
    client.on('close', closeBoth)
    upstream.on('close', closeBoth)
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))

  return {
    port: (server.address() as net.AddressInfo).port,
    arm: (fault) => {
      armed = fault
    },
    fired: () => firedCount,
    killConnections: () => {
      for (const socket of sockets) socket.destroy()
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
