// O SERVIDOR WEBSOCKET DA 4033 — "resultado pronto", empurrado.
//
// ───────────────────────────────────────────────────────────────────────────
// A EXCEÇÃO "GATEWAY REGISTRADO PELA CLASSE, NUNCA POR FÁBRICA" — onde ela
// está, e por que ela não aparece neste arquivo.
//
// O plano desta fase traz uma lição do laboratório irmão, e ela é real: num
// contêiner NestJS, **um gateway de WebSocket só é descoberto se registrado
// pela CLASSE**. Registrá-lo com `useFactory` faz o metatype do provider ser a
// função fábrica, o `WebSocketsController` não acha os metadados do decorator,
// nenhum handler é montado, e o `upgrade` responde **404** — sem erro no boot,
// sem aviso, com a aplicação subindo normalmente. A correção é registrar a
// classe e injetar as dependências com `@Inject` explícito, para que a
// dependência continue escrita em algum lugar.
//
// **Esta exceção não se aplica a este arquivo, e dizer isso é mais honesto do
// que importar um framework para reproduzir a armadilha.** Não há contêiner de
// DI neste repositório: a borda é `node:http` cru por decisão declarada em
// `packages/messaging/src/http.ts` e no passo 5 do documento de arquitetura, e
// toda dependência é construída e passada à mão na raiz de composição
// (`src/service.ts`). Não existe `useFactory` porque não existe fábrica de
// provider; o hub é um objeto que esta função recebe por parâmetro, e se ele
// não chegasse o TypeScript recusaria a chamada.
//
// **O gatilho foi alcançado pela METADE na Fase 3b, e a exceção continua não se
// aplicando.** O `apps/gateway` nasceu **e** expõe WebSocket (o `upgrade` em
// `/notifications`, na 4000). O que não aconteceu é a outra metade: ele NÃO
// nasceu sobre NestJS. A revisão foi feita — o argumento do framework passou a
// ter conteúdo, com autenticação, RBAC, auditoria e circuit breaker — e o que
// decidiu foi a regra de sempre: os pacotes do Nest declaram
// `typescript ^5.x`/`^6.x`, este repositório roda TS 7 sem passo de build, e a
// regra herdada do `api-styles-lab` é "resolver sem o pacote, nunca rebaixar o
// TypeScript". Está escrito por extenso no topo de `apps/gateway/src/service.ts`
// e no passo 5.
//
// **O gatilho continua registrado, com a metade que falta nomeada:** o dia em
// que algum processo deste repositório expuser WebSocket a partir de um
// contêiner de DI.
//
// ───────────────────────────────────────────────────────────────────────────
// O PROTOCOLO, E POR QUE ELE TEM UMA CONFIRMAÇÃO.
//
// `{"type":"subscribe","patientId":"PAT-0001"}` entra, `{"type":"subscribed",...}`
// sai. A confirmação não é cortesia: ela é o que permite a um teste ESPERAR UM
// EVENTO em vez de dormir. Um `sleep` entre "assinei" e "emiti o laudo" é a
// forma mais barata de uma suíte virar intermitente, e este repositório não
// tem teste intermitente — a mesma regra que fez `scripts/service-process.ts`
// esperar pela linha de prontidão em vez de por dois segundos.
import { createServer, type Server } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { WebSocketServer, type WebSocket } from 'ws'
import { ContractViolation, parseSubscribeCommand, SUBSCRIPTION_CONFIRMED } from '@hospital/contracts'
import { listen, closeServer } from '@hospital/messaging'
import type { ResultNotificationHub } from './notifications.ts'

export interface NotificationEndpoint {
  readonly server: Server
  readonly sockets: WebSocketServer
  readonly port: number
  stop(): Promise<void>
}

export async function startNotificationEndpoint(
  hub: ResultNotificationHub,
  port: number,
  /** TLS, como dado. Ausente: texto claro. Ver `createJsonServer`. */
  tls: { readonly key: string; readonly cert: string } | null = null,
): Promise<NotificationEndpoint> {
  // UM SERVIDOR HTTP PRÓPRIO, e não o do REST. A 4033 é a porta do plano para
  // a notificação, e dividir a porta com a leitura faria "o Laboratório
  // empurra" e "o Laboratório responde" serem a mesma superfície — que é
  // exatamente a confusão que a §7.1 existe para desfazer.
  const onRequest = (_request: unknown, response: import('node:http').ServerResponse): void => {
    // Qualquer requisição HTTP comum nesta porta é engano de quem chamou. Ela
    // responde dizendo o que a porta é, em vez de ficar pendurada.
    const payload = Buffer.from(
      JSON.stringify({
        error: {
          name: 'NotAnUpgrade',
          message: 'this port speaks WebSocket; the REST surface of the laboratory is elsewhere',
        },
      }),
      'utf8',
    )
    response.writeHead(426, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(payload.byteLength),
      upgrade: 'websocket',
    })
    response.end(payload)
  }
  const server: Server =
    tls === null
      ? createServer(onRequest)
      : (createSecureServer({ key: tls.key, cert: tls.cert }, onRequest) as Server)

  const sockets = new WebSocketServer({ server })

  sockets.on('connection', (socket: WebSocket) => {
    const sink = { send: (text: string): void => socket.send(text) }
    socket.on('message', (raw: Buffer | ArrayBuffer | Buffer[]) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw.toString()) as unknown
      } catch {
        refuse(socket, 'the message is not JSON')
        return
      }
      try {
        const command = parseSubscribeCommand(parsed)
        hub.subscribe(sink, command.patientId)
        // A CONFIRMAÇÃO. Ver o topo: é ela que dá ao cliente — e ao teste —
        // um evento pelo qual esperar.
        socket.send(
          JSON.stringify({ type: SUBSCRIPTION_CONFIRMED, patientId: command.patientId }),
        )
      } catch (error) {
        refuse(
          socket,
          error instanceof ContractViolation ? error.message : 'the message was refused',
        )
      }
    })
    // Esquecer no `close` E no `error`: um socket que morre por erro não
    // dispara `close` em toda versão, e um sink esquecido no mapa é uma
    // escrita num socket morto a cada laudo emitido.
    socket.on('close', () => hub.forget(sink))
    socket.on('error', () => hub.forget(sink))
  })

  const address = await listen(server, port)
  return {
    server,
    sockets,
    port: address.port,
    stop: async (): Promise<void> => {
      // Fechar os clientes ANTES do servidor. `WebSocketServer.close()` espera
      // os clientes saírem, e um cliente de teste com a conexão aberta
      // deixaria o desligamento pendurado — a mesma armadilha que
      // `closeServer` resolve com `closeAllConnections`.
      for (const client of sockets.clients) client.terminate()
      await new Promise<void>((resolve) => sockets.close(() => resolve()))
      await closeServer(server)
    },
  }
}

function refuse(socket: WebSocket, message: string): void {
  socket.send(JSON.stringify({ type: 'error', message }))
}
