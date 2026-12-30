// O SERVIDOR GRAPHQL DA 4032.
//
// ───────────────────────────────────────────────────────────────────────────
// APOLLO COMO MOTOR, `node:http` COMO TRANSPORTE — e a escolha é deliberada.
//
// O `@apollo/server` resolve o que é difícil (parse, validação contra o SDL,
// pipeline de execução, formatação de erro) e expõe
// `executeHTTPGraphQLRequest`, que é a API documentada para quem traz o
// próprio transporte. Usá-la em vez do `startStandaloneServer` mantém TRÊS
// coisas que este repositório já decidiu e não quer reabrir por um serviço:
//
//   1. **Um servidor HTTP só no repositório.** `packages/messaging/src/http.ts`
//      explica por que a borda é `node:http` cru. Trazer o Express do
//      standalone poria um segundo servidor HTTP no processo, com o seu próprio
//      tratamento de erro e o seu próprio desligamento.
//   2. **`content-length` explícito.** O benchmark da §7.3 conta bytes de
//      resposta, e uma resposta em `chunked` obrigaria o cliente a somar
//      pedaços para chegar ao número que o servidor escreveu.
//   3. **Desligamento sem espera.** `closeServer` fecha as conexões vivas na
//      hora (ver o comentário lá); o plugin de dreno do standalone tem período
//      de graça, e período de graça num teste vira segundo de espera.
//
// ───────────────────────────────────────────────────────────────────────────
// `includeStacktraceInErrorResponses: false` NÃO É ENDURECIMENTO. É DETERMINISMO.
//
// Por padrão o Apollo inclui o stack no corpo do erro quando `NODE_ENV` não é
// `production` — e o stack carrega CAMINHOS ABSOLUTOS DA MÁQUINA. Qualquer
// resposta de erro passaria a conter `C:\Users\...` numa máquina e `/home/...`
// noutra. Nada deste serviço entra em artefato versionado hoje; a linha está
// aqui para que, no dia em que entrar, ela não comece a oscilar em silêncio —
// e porque devolver stack ao cliente é devolver a planta do servidor.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createSecureServer } from 'node:https'
import { Buffer } from 'node:buffer'
import { ApolloServer, HeaderMap } from '@apollo/server'
import { LABORATORY_GRAPHQL_PATH, loadLaboratorySdl } from '@hospital/contracts'
import type { Kysely } from 'kysely'
import type { LaboratoryDatabase } from './database.ts'
import { createLoaders, type LoaderOptions } from './loaders.ts'
import { LaboratoryRepository } from './repository.ts'
import { laboratoryResolvers, type LaboratoryGraphQLContext } from './resolvers.ts'

export interface GraphQLEndpoint {
  readonly server: Server
  readonly apollo: ApolloServer<LaboratoryGraphQLContext>
  /**
   * O repositório da ÚLTIMA requisição atendida.
   *
   * Ele existe para o spec que mede o N+1: o contador de chamadas vive no
   * repositório, o repositório vive na requisição, e sem isto o teste não teria
   * como ler o número depois que a requisição terminou. Nenhum caminho de
   * produção lê este campo.
   */
  lastRepository(): LaboratoryRepository | null
  stop(): Promise<void>
}

export interface GraphQLOptions {
  /** Repassado a `createLoaders`. Só o spec do N+1 passa alguma coisa aqui. */
  readonly loaders?: LoaderOptions
  /**
   * TLS. Presente: a 4032 atende HTTPS. Ausente: texto claro.
   *
   * Ele chega como DADO (duas strings PEM) e não como diretório: quem lê do
   * disco é `@hospital/security`, e a raiz de composição do serviço liga os
   * dois. É a mesma inversão de `createJsonServer`.
   */
  readonly tls?: { readonly key: string; readonly cert: string }
}

export async function createGraphQLEndpoint(
  database: Kysely<LaboratoryDatabase>,
  options: GraphQLOptions = {},
): Promise<GraphQLEndpoint> {
  const apollo = new ApolloServer<LaboratoryGraphQLContext>({
    // O SDL VEM DO DISCO, de `packages/contracts/graphql/`. Ver
    // `laboratory-graphql.ts`: é isto que obriga o Dockerfile a copiar o
    // diretório de contratos, e a falha de não copiar aparece no BOOT.
    typeDefs: loadLaboratorySdl(),
    resolvers: laboratoryResolvers,
    includeStacktraceInErrorResponses: false,
  })
  await apollo.start()

  let latest: LaboratoryRepository | null = null

  const onRequest = (request: IncomingMessage, response: ServerResponse): void => {
    void handle(request, response)
  }
  // `https.Server` estende `http.Server`: o tipo continua um só e o resto
  // deste arquivo não tem ramo nenhum por causa de TLS.
  const server: Server =
    options.tls === undefined
      ? createServer(onRequest)
      : (createSecureServer(
          { key: options.tls.key, cert: options.tls.cert },
          onRequest,
        ) as Server)

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://laboratory.invalid')
    if (url.pathname !== LABORATORY_GRAPHQL_PATH) {
      write(response, 404, {
        'content-type': 'application/json; charset=utf-8',
      }, JSON.stringify({
        error: {
          name: 'NoSuchRoute',
          message: `${request.method ?? 'GET'} ${url.pathname}; the laboratory serves GraphQL at ${LABORATORY_GRAPHQL_PATH}`,
        },
      }))
      return
    }

    const headers = new HeaderMap()
    for (const [name, value] of Object.entries(request.headers)) {
      if (typeof value === 'string') headers.set(name, value)
      else if (Array.isArray(value)) headers.set(name, value.join(', '))
    }

    let body: unknown
    try {
      body = await readBody(request)
    } catch (error) {
      write(response, 400, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify({
        errors: [{ message: error instanceof Error ? error.message : String(error) }],
      }))
      return
    }

    // UM REPOSITÓRIO E UM CONJUNTO DE LOADERS POR REQUISIÇÃO. Ver `loaders.ts`:
    // um loader por processo seria um cache global, e o laudo emitido por
    // `POST /exams/:id/report` ficaria invisível para sempre.
    const repository = new LaboratoryRepository(database)
    latest = repository
    const context: LaboratoryGraphQLContext = {
      repository,
      loaders: createLoaders(repository, options.loaders ?? {}),
    }

    const result = await apollo.executeHTTPGraphQLRequest({
      httpGraphQLRequest: {
        method: request.method ?? 'POST',
        headers,
        search: url.search,
        body,
      },
      context: async () => context,
    })

    if (result.body.kind !== 'complete') {
      // `chunked` só aparece com `@defer`/`@stream`, que este esquema não tem.
      // Lançar é melhor do que montar os pedaços num caminho que ninguém
      // exercita: um caminho não exercitado é um caminho que não funciona.
      throw new Error('the laboratory schema has no incremental delivery, and the response is chunked')
    }
    const outgoing: Record<string, string> = {}
    for (const [name, value] of result.headers) outgoing[name] = value
    write(response, result.status ?? 200, outgoing, result.body.string)
  }

  return {
    server,
    apollo,
    lastRepository: () => latest,
    stop: async (): Promise<void> => {
      await apollo.stop()
    },
  }
}

const MAXIMUM_BODY_BYTES = 1_048_576

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    size += buffer.byteLength
    if (size > MAXIMUM_BODY_BYTES) {
      throw new Error(`the request body exceeded ${MAXIMUM_BODY_BYTES} bytes`)
    }
    chunks.push(buffer)
  }
  if (size === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function write(
  response: ServerResponse,
  status: number,
  headers: Readonly<Record<string, string>>,
  text: string,
): void {
  const payload = Buffer.from(text, 'utf8')
  response.writeHead(status, {
    ...headers,
    // EXPLÍCITO, como no servidor REST e pelo mesmo motivo: o que o servidor
    // escreveu tem de ser contável por quem lê.
    'content-length': String(payload.byteLength),
  })
  response.end(payload)
}
