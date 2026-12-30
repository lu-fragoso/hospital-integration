// O FRONTE GRAPHQL DO GATEWAY — o segundo transporte sobre o recurso `exam`.
//
// Ele é o que torna a matriz de conformidade uma COMPARAÇÃO: `Query.exams` e
// `GET /patients/:id/exams` perguntam a mesma coisa sobre o mesmo recurso, com
// a MESMA leitura por trás (`LaboratoryRepository`). Se as decisões divergirem,
// o teste de conformidade fica vermelho — que é a quarta falha deste projeto
// sendo impedida em vez de descoberta.
//
// ───────────────────────────────────────────────────────────────────────────
// A LISTA DE CONSULTAS PERMITIDAS, E POR QUE ELA É SEGURANÇA E NÃO RIGIDEZ.
//
// Autorizar GraphQL por recurso significa saber qual paciente a consulta
// alcança. A forma ingênua — ler `variables.patientId` — tem um buraco que não
// fecha:
//
//     query { exams(patientId: "PAT-0002") { id } }
//     variables: { "patientId": "PAT-0001" }
//
// O gateway autorizaria `PAT-0001` e o Laboratório serviria `PAT-0002`. A
// variável não está ligada ao documento, e nada obriga que esteja.
//
// As saídas eram duas: pôr um analisador de GraphQL dentro do gateway — e com
// ele a obrigação de acompanhar a semântica da linguagem —, ou aceitar apenas
// documentos conhecidos. Este gateway aceita apenas os DOIS documentos
// publicados em `packages/contracts`, por igualdade de texto. É o padrão de
// "persisted queries", e aqui ele é o que amarra variável e documento.
//
// O CUSTO ESTÁ DECLARADO: o gateway não é um endpoint GraphQL genérico.
// Publicar uma consulta nova é editar o contrato, e um cliente que escreva o
// seu próprio documento recebe `400 QueryNotAllowed`. A alternativa teria sido
// um buraco de autorização silencioso, e entre rigidez declarada e buraco
// silencioso esta decisão é fácil.
import { ALLOWED_GRAPHQL_QUERIES, LABORATORY_GRAPHQL_PATH } from '@hospital/contracts'
import { jsonCall, type JsonResponse, type Route } from '@hospital/messaging'
import type { AccessControl } from './access-control.ts'
import { CircuitOpen, type BreakerRegistry } from './circuit-breaker.ts'
import type { OwnershipResolver } from './ownership.ts'
import { UpstreamUnreachable } from './rest.ts'
import { GATEWAY_GRAPHQL_PATH, GRAPHQL_SURFACE } from './routes.ts'
import type { UpstreamConfiguration } from './upstreams.ts'

export class QueryNotAllowed extends Error {
  constructor(readonly operations: readonly string[]) {
    super(
      'this gateway serves a published set of GraphQL documents and this is not one of them. ' +
        `The published operations are: ${operations.join(', ')}. The restriction is what binds ` +
        'the authorised variable to the document that uses it.',
    )
    this.name = 'QueryNotAllowed'
  }
}

export function translateGraphQLFrontError(error: unknown): JsonResponse | null {
  if (error instanceof QueryNotAllowed) {
    return {
      status: 400,
      body: { errors: [{ message: error.message, extensions: { code: error.name } }] },
    }
  }
  return null
}

export interface GraphQLRequestBody {
  readonly query: string
  readonly variables: Readonly<Record<string, unknown>>
}

/** Lê o corpo da requisição GraphQL, recusando o que não é um documento publicado. */
export function parseGraphQLRequest(raw: unknown): GraphQLRequestBody {
  const body = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const query = typeof body['query'] === 'string' ? body['query'] : ''
  const variables =
    body['variables'] !== null && typeof body['variables'] === 'object'
      ? (body['variables'] as Record<string, unknown>)
      : {}
  return { query, variables }
}

export interface GraphQLFrontDependencies {
  readonly access: AccessControl
  readonly ownership: OwnershipResolver
  readonly upstreams: UpstreamConfiguration
  readonly breakers: BreakerRegistry
}

export function gatewayGraphQLRoute(dependencies: GraphQLFrontDependencies): Route {
  return {
    method: 'POST',
    path: GATEWAY_GRAPHQL_PATH,
    handler: async (request) => {
      const principal = await dependencies.access.authenticate(request.headers)
      const { query, variables } = parseGraphQLRequest(request.body)
      const published = ALLOWED_GRAPHQL_QUERIES[query]
      if (published === undefined) {
        throw new QueryNotAllowed(
          Object.values(ALLOWED_GRAPHQL_QUERIES).map((entry) => entry.operation),
        )
      }

      const given = variables[published.variable]
      const value = typeof given === 'string' ? given : ''
      // DUAS FORMAS DE ALCANCE, E A SEGUNDA CUSTA UMA CHAMADA. `patientId`
      // resolve direto; `id` é um EXAME, e de quem ele é só o Laboratório
      // sabe — ver `ownership.ts` para por que o gateway não pode perguntar ao
      // banco.
      const patientId =
        published.variable === 'patientId'
          ? value
          : (
              await dependencies.ownership.resolve({
                resource: 'exam',
                id: value,
                service: 'laboratory',
                path: '/internal/ownership/exams/:id',
              })
            ).patientId

      await dependencies.access.authorize(principal, GRAPHQL_SURFACE.policy, 'graphql', {
        patientId,
        resourceId: value,
      })

      const endpoint = dependencies.upstreams.endpoints.laboratory
      if (endpoint.graphql === null) {
        throw new UpstreamUnreachable('laboratory', new Error('no GraphQL endpoint configured'))
      }
      const breaker = dependencies.breakers.of('laboratory')
      try {
        const outcome = await breaker.run(
          () =>
            jsonCall(`${endpoint.graphql ?? ''}${LABORATORY_GRAPHQL_PATH}`, {
              method: 'POST',
              body: JSON.stringify({ query, variables }),
              ...(dependencies.upstreams.certificateAuthority === null
                ? {}
                : { ca: dependencies.upstreams.certificateAuthority }),
            }),
          (result) => result.status >= 500,
        )
        // O CORPO VOLTA COMO VEIO, INCLUSIVE O 200 COM `errors` DENTRO. O
        // gateway não traduz GraphQL: a armadilha do 200 que não é sucesso é
        // do cliente, e `graphqlQuery` é quem a fecha. Um gateway que
        // "corrigisse" o status quebraria todo cliente que já sabe disso.
        return { status: outcome.status, body: outcome.body }
      } catch (error) {
        if (error instanceof CircuitOpen) throw error
        throw new UpstreamUnreachable('laboratory', error)
      }
    },
  }
}
