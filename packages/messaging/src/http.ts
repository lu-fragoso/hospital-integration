// O SERVIDOR HTTP MÍNIMO, e por que ele mora neste pacote.
//
// Dois serviços expõem a MESMA superfície operacional: `GET /health` e
// `POST /internal/messaging/pump`. O pump é mensageria, e duas implementações
// dele seriam dois comportamentos — exatamente a falha nº 4 do projeto
// ("superfície divergindo"), na sua forma mais barata. As rotas de negócio,
// essas sim, são de cada serviço e ficam em cada serviço.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE `node:http` CRU E NÃO UM FRAMEWORK.
//
// O README do repositório lista NestJS na stack desde antes do primeiro
// commit de código. Ele NÃO é usado nesta fase, e a decisão está declarada
// aqui, no README e no passo 5 do documento de arquitetura, em vez de o
// leitor descobrir pela ausência:
//
//   1. A superfície REST desta fase é de SEIS rotas somadas entre os dois
//      serviços, nenhuma com injeção de dependência não trivial. Um contêiner
//      de DI para seis handlers é cerimônia, e cerimônia num portfólio de
//      arquitetura é ruído.
//   2. O repositório roda TypeScript SEM passo de build, pelo require-hook do
//      swc, sobre TypeScript 7.1.2. A regra do projeto, herdada do
//      `api-styles-lab`, é "resolver sem o pacote, nunca rebaixar o
//      TypeScript". Trazer um framework que carrega o seu próprio par de
//      versões para a borda seria assumir esse risco numa fase cujo entregável
//      é outro — o artefato da §7.3.
//   3. O benchmark da §7.3 CONTA BYTES de resposta. Contar o que o servidor
//      escreveu, e só isso, é mais simples de defender quando o servidor é o
//      `node:http` do runtime do que quando há camadas de serialização no meio.
//
// O custo declarado: validação, roteamento e tratamento de erro são escritos
// aqui, e são deste arquivo. A revisão natural é a Fase 3, quando o gateway
// trouxer autenticação, RBAC e circuit breaker — aí o argumento do framework
// passa a ter conteúdo.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import type { AddressInfo } from 'node:net'

export interface JsonRequest {
  readonly method: string
  readonly path: string
  readonly params: Readonly<Record<string, string>>
  readonly query: URLSearchParams
  readonly body: unknown
  /**
   * OS CABEÇALHOS, acrescentados na Fase 3 porque o gateway precisa do
   * `Authorization` e de mais nada.
   *
   * Eles não estavam aqui antes de propósito: nenhum dos três serviços lê
   * cabeçalho, e um campo que ninguém usa é superfície que alguém vai usar
   * errado. Agora há um consumidor, e ele é o único — a autenticação mora no
   * gateway, e os serviços continuam sem ler cabeçalho nenhum.
   */
  readonly headers: Readonly<Record<string, string | string[] | undefined>>
}

export interface JsonResponse {
  readonly status: number
  readonly body: unknown
}

export type JsonHandler = (request: JsonRequest) => Promise<JsonResponse>

export interface Route {
  readonly method: string
  /** `/patients/:id/prescriptions` — segmentos com `:` são parâmetros. */
  readonly path: string
  readonly handler: JsonHandler
}

/** Como um serviço traduz os seus próprios erros. Devolver `null` cai no 500 genérico. */
export type ErrorTranslator = (error: unknown) => JsonResponse | null

export interface MatchedRoute {
  readonly route: Route
  readonly params: Readonly<Record<string, string>>
}

export function matchRoute(
  routes: readonly Route[],
  method: string,
  path: string,
): MatchedRoute | null {
  const actual = path.split('/').filter((segment) => segment.length > 0)
  for (const route of routes) {
    if (route.method !== method) continue
    const expected = route.path.split('/').filter((segment) => segment.length > 0)
    if (expected.length !== actual.length) continue
    const params: Record<string, string> = {}
    let matched = true
    for (const [index, segment] of expected.entries()) {
      const given = actual[index]
      if (given === undefined) {
        matched = false
        break
      }
      if (segment.startsWith(':')) {
        params[segment.slice(1)] = decodeURIComponent(given)
        continue
      }
      if (segment !== given) {
        matched = false
        break
      }
    }
    if (matched) return { route, params }
  }
  return null
}

const MAXIMUM_BODY_BYTES = 1_048_576

export async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    size += buffer.byteLength
    if (size > MAXIMUM_BODY_BYTES) {
      // Um teto explícito, porque sem ele um corpo sem fim é memória sem fim.
      throw new Error(`the request body exceeded ${MAXIMUM_BODY_BYTES} bytes`)
    }
    chunks.push(buffer)
  }
  if (size === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

/**
 * O GANCHO DO LIMITE DE TRANSPORTE — e ele é código de produção, não um
 * ponto de extensão genérico.
 *
 * A Fase 2 injeta falha de infraestrutura em TRÊS limites: um interceptor do
 * servidor gRPC, um middleware do consumidor AMQP, e este. O terceiro existe
 * porque os comandos que o mediador manda ao Prontuário atravessam REST — o
 * gRPC da §7.1 é a fronteira Prontuário → Farmácia, e inventar um segundo
 * contrato gRPC só para ter um lugar onde injetar seria desenhar a arquitetura
 * em volta do teste.
 *
 * O gancho roda ANTES do handler, vê a rota e o corpo já lidos, e pode
 * derrubar a requisição como a rede a derrubaria. Quem o fornece é a raiz de
 * composição do serviço; quando a injeção está desligada por ambiente ele não
 * faz nada, e é esse o controle negativo de todo cenário de compensação.
 */
export type BeforeHandler = (request: JsonRequest, route: Route) => void

/**
 * O MATERIAL TLS, como DADO e não como dependência.
 *
 * `packages/messaging` não importa `@hospital/security`: o que ele recebe são
 * duas strings PEM. Quem as LÊ do disco, quem sabe onde elas moram e quem
 * decide se TLS está ligado é o pacote de segurança, e a raiz de composição de
 * cada serviço é quem liga os dois. A inversão oposta — a mensageria sabendo
 * de certificado — faria o outbox depender do pacote de segurança por causa
 * de uma opção de servidor.
 */
export interface TlsCredentials {
  readonly key: string
  readonly cert: string
}

export interface JsonServerOptions {
  readonly routes: readonly Route[]
  readonly translateError?: ErrorTranslator
  readonly beforeHandler?: BeforeHandler
  /** Presente: o servidor atende HTTPS. Ausente: texto claro, declarado. */
  readonly tls?: TlsCredentials
}

export function createJsonServer(options: JsonServerOptions): Server {
  const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
    void handle(options, request, response)
  }
  // `https.Server` ESTENDE `http.Server`, então o tipo de retorno continua
  // sendo um só e `listen`/`closeServer` servem aos dois sem ramo nenhum.
  return options.tls === undefined
    ? createServer(onRequest)
    : (createSecureServer({ key: options.tls.key, cert: options.tls.cert }, onRequest) as Server)
}

async function handle(
  options: JsonServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://service.invalid')
  const matched = matchRoute(options.routes, request.method ?? 'GET', url.pathname)
  if (matched === null) {
    write(response, {
      status: 404,
      body: { error: { name: 'NoSuchRoute', message: `${request.method} ${url.pathname}` } },
    })
    return
  }
  try {
    const body = await readJsonBody(request)
    const jsonRequest: JsonRequest = {
      method: request.method ?? 'GET',
      path: url.pathname,
      params: matched.params,
      query: url.searchParams,
      body,
      headers: request.headers,
    }
    // O limite de transporte. Ver `BeforeHandler`: o que ele lança é traduzido
    // pelo serviço como qualquer outro erro, e por isso uma falha injetada
    // chega a quem chamou com o mesmo formato de uma falha de verdade.
    options.beforeHandler?.(jsonRequest, matched.route)
    const result = await matched.route.handler(jsonRequest)
    write(response, result)
  } catch (error) {
    const translated = options.translateError?.(error) ?? null
    if (translated !== null) {
      write(response, translated)
      return
    }
    // 500 com o nome e a mensagem do erro. Sem stack: ela é log, não resposta.
    write(response, {
      status: 500,
      body: {
        error: {
          name: error instanceof Error ? error.name : 'Error',
          message: error instanceof Error ? error.message : String(error),
        },
      },
    })
  }
}

function write(response: ServerResponse, result: JsonResponse): void {
  const payload = Buffer.from(JSON.stringify(result.body), 'utf8')
  response.writeHead(result.status, {
    'content-type': 'application/json; charset=utf-8',
    // `content-length` explícito: o benchmark da §7.3 conta bytes de resposta,
    // e um corpo em chunked faria o cliente ter de somar pedaços para chegar
    // ao mesmo número que o servidor escreveu.
    'content-length': String(payload.byteLength),
  })
  response.end(payload)
}

export async function listen(server: Server, port: number, host = '0.0.0.0'): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('the server did not bind to a TCP address')
  }
  return address
}

export async function closeServer(server: Server): Promise<void> {
  // `close()` sozinho espera as conexões abertas terminarem, e um cliente com
  // keep-alive — o `fetch` do Node é um — mantém a sua aberta. Sem a linha
  // abaixo, derrubar um serviço no benchmark da §7.3 ficaria pendurado, e a
  // correção óbvia seria um timeout: tempo entrando num caminho que não
  // precisa dele.
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)))
  })
}
