// O FRONTE WEBSOCKET DO GATEWAY — o terceiro transporte sobre o recurso
// `exam`, e o único que NÃO é requisição-resposta.
//
// ───────────────────────────────────────────────────────────────────────────
// ONDE A DECISÃO ACONTECE, E POR QUE ELA ACONTECE DUAS VEZES.
//
// Num transporte requisição-resposta há um momento óbvio para decidir: antes
// de responder. Aqui há dois, e ignorar o segundo é o erro clássico:
//
//   1. no `subscribe` — "este sujeito pode ler os exames deste paciente?";
//   2. **em cada empurrão** — porque a política é POR RECURSO, e o conjunto de
//      exames de um paciente muda enquanto o socket está aberto. Um laudo
//      emitido depois da assinatura é um recurso novo, e autorizá-lo pela
//      decisão de um minuto atrás é confiar numa resposta que ninguém pediu.
//
// A segunda decisão é a mesma função pura da primeira (`decide`), e por isso
// ela é barata. Cada empurrão autorizado escreve a sua própria linha de
// auditoria, com `transport: 'websocket'` — é o que torna "quem acessou qual
// exame e quando" verdadeiro também para o dado que o servidor EMPURRA, e não
// só para o que o cliente pede.
//
// FAIL-CLOSED TAMBÉM AQUI: se a trilha de auditoria recusar a escrita, o
// empurrão NÃO é entregue e o socket é fechado com um erro nomeado. Um socket
// que continuasse entregando com a trilha fora do ar seria o único caminho de
// leitura sem registro da plataforma.
//
// ───────────────────────────────────────────────────────────────────────────
// O TOKEN NA QUERY STRING, E O CUSTO DISSO.
//
// `new WebSocket(url)` no navegador NÃO permite cabeçalho — é limitação da
// API, não escolha de ninguém. Então o gateway aceita `?access_token=` além do
// `Authorization`. O custo é real e está declarado: token em URL aparece em
// log de servidor, em histórico e em `Referer`. A mitigação possível aqui é
// que o token é de vida curta e a plataforma é de dados sintéticos; a
// mitigação de produção seria um ticket de uso único trocado por HTTP antes do
// `upgrade`, e esse é o gatilho registrado no passo 9.
import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import {
  EXAM_RESULT_READY,
  parseServerMessage,
  parseSubscribeCommand,
  ContractViolation,
  SUBSCRIBE,
  SUBSCRIPTION_CONFIRMED,
} from '@hospital/contracts'
import { AuditWriteFailed } from '@hospital/security'
import { Forbidden, Unauthenticated, type AccessControl, type Principal } from './access-control.ts'
import { GATEWAY_WEBSOCKET_PATH, WEBSOCKET_SURFACE } from './routes.ts'
import type { UpstreamConfiguration } from './upstreams.ts'

export interface WebSocketFrontDependencies {
  readonly access: AccessControl
  readonly upstreams: UpstreamConfiguration
}

export interface NotificationFront {
  readonly sockets: WebSocketServer
  /** Quantas assinaturas foram recusadas. É o que torna a negação asserível sem ler log. */
  readonly refusals: () => number
  stop(): Promise<void>
}

function refuse(socket: WebSocket, message: string): void {
  socket.send(JSON.stringify({ type: 'error', message }))
  socket.close()
}

/**
 * Lê o token do cabeçalho OU da query string. Ver o cabeçalho deste arquivo
 * para por que a segunda forma existe e o que ela custa.
 */
export function authorizationHeadersOf(
  request: IncomingMessage,
): Readonly<Record<string, string | string[] | undefined>> {
  if (request.headers['authorization'] !== undefined) return request.headers
  const url = new URL(request.url ?? '/', 'http://gateway.invalid')
  const token = url.searchParams.get('access_token')
  if (token === null) return request.headers
  return { ...request.headers, authorization: `Bearer ${token}` }
}

export function installNotificationFront(
  server: Server,
  dependencies: WebSocketFrontDependencies,
): NotificationFront {
  const sockets = new WebSocketServer({ noServer: true })
  let refusals = 0

  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '/', 'http://gateway.invalid')
    if (url.pathname !== GATEWAY_WEBSOCKET_PATH) {
      socket.destroy()
      return
    }
    // A AUTENTICAÇÃO ACONTECE ANTES DO `upgrade`, e isso importa: um socket
    // aceito e fechado depois já é um socket que existiu. Com a recusa aqui, a
    // resposta é um `401` HTTP comum, que é o que um cliente consegue ler.
    void (async () => {
      let principal: Principal
      try {
        principal = await dependencies.access.authenticate(authorizationHeadersOf(request))
      } catch (error) {
        refusals += 1
        const reason = error instanceof Unauthenticated ? error.reason : 'unauthenticated'
        socket.write(
          `HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json\r\n` +
            `connection: close\r\n\r\n{"error":{"name":"Unauthenticated","reason":"${reason}"}}`,
        )
        socket.destroy()
        return
      }
      sockets.handleUpgrade(request, socket, head, (client) => {
        attach(client, principal, dependencies, () => {
          refusals += 1
        })
      })
    })()
  })

  return {
    sockets,
    refusals: () => refusals,
    stop: async (): Promise<void> => {
      for (const client of sockets.clients) client.terminate()
      await new Promise<void>((resolve) => sockets.close(() => resolve()))
    },
  }
}

function attach(
  client: WebSocket,
  principal: Principal,
  dependencies: WebSocketFrontDependencies,
  countRefusal: () => void,
): void {
  let upstream: WebSocket | null = null

  client.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
    void (async () => {
      let command
      try {
        command = parseSubscribeCommand(JSON.parse(raw.toString()) as unknown)
      } catch (error) {
        countRefusal()
        refuse(client, error instanceof ContractViolation ? error.message : 'the message was refused')
        return
      }
      try {
        await dependencies.access.authorize(principal, WEBSOCKET_SURFACE.policy, 'websocket', {
          patientId: command.patientId,
          resourceId: command.patientId,
        })
      } catch (error) {
        countRefusal()
        if (error instanceof Forbidden) {
          refuse(client, 'forbidden')
          return
        }
        if (error instanceof AuditWriteFailed) {
          refuse(client, 'the subscription could not be audited, so it was refused')
          return
        }
        throw error
      }
      if (upstream !== null) {
        // Reassinar troca o paciente, como o hub do Laboratório já faz. O
        // socket de cima é fechado e um novo é aberto, porque a assinatura
        // vive no socket de baixo.
        upstream.close()
        upstream = null
      }
      upstream = await openUpstream(client, principal, command.patientId, dependencies, countRefusal)
    })()
  })

  const closeBoth = (): void => {
    upstream?.close()
    upstream = null
  }
  client.on('close', closeBoth)
  client.on('error', closeBoth)
}

async function openUpstream(
  client: WebSocket,
  principal: Principal,
  patientId: string,
  dependencies: WebSocketFrontDependencies,
  countRefusal: () => void,
): Promise<WebSocket> {
  const endpoint = dependencies.upstreams.endpoints.laboratory
  const url = endpoint.websocket ?? ''
  const upstream = new WebSocket(url, {
    ...(dependencies.upstreams.certificateAuthority === null
      ? {}
      : { ca: dependencies.upstreams.certificateAuthority }),
  })

  upstream.on('open', () => {
    upstream.send(JSON.stringify({ type: SUBSCRIBE, patientId }))
  })

  upstream.on('message', (raw: Buffer) => {
    void (async () => {
      let message
      try {
        message = parseServerMessage(JSON.parse(raw.toString()) as unknown)
      } catch {
        return
      }
      if (message.type === SUBSCRIPTION_CONFIRMED) {
        // A confirmação é repassada tal e qual: é por ela que o cliente — e o
        // teste — espera, em vez de dormir.
        client.send(JSON.stringify(message))
        return
      }
      if (message.type !== EXAM_RESULT_READY) {
        client.send(JSON.stringify(message))
        return
      }
      // A SEGUNDA DECISÃO. Ver o cabeçalho: a política é por recurso, e o
      // recurso empurrado é novo.
      try {
        await dependencies.access.authorize(principal, WEBSOCKET_SURFACE.policy, 'websocket', {
          patientId: message.patientId,
          resourceId: message.examId,
        })
      } catch (error) {
        countRefusal()
        if (error instanceof Forbidden) {
          refuse(client, 'forbidden')
          return
        }
        if (error instanceof AuditWriteFailed) {
          refuse(client, 'the push could not be audited, so it was not delivered')
          return
        }
        throw error
      }
      client.send(JSON.stringify(message))
    })()
  })

  upstream.on('error', () => {
    countRefusal()
    refuse(client, 'the laboratory notification endpoint is unreachable')
  })

  return upstream
}
