// A SUPERFÍCIE REST DO MODELO DE LEITURA, na 4050.
//
// Uma rota pública de leitura, a de saúde, e três rotas internas. A divisão é
// a mesma dos outros serviços: o que é operação fica sob `/internal/` e NÃO é
// exposto pelo gateway.
//
// `POST /internal/projection/rebuild` É OPERAÇÃO, E NÃO UM ENDPOINT DE
// NEGÓCIO. Reconstruir a projeção é uma manobra de operador — a que se faz
// quando a regra de projeção muda e o modelo precisa ser refeito do log —, e
// expô-la pelo gateway daria a ela um nome público que ela não deve ter. Ela
// existe como rota porque é assim que a suíte, o benchmark e um humano com um
// `curl` dentro da rede a acionam pelo MESMO caminho; dois caminhos é como o
// que o CI exercita passa a divergir do que o operador roda.
import type { Kysely } from 'kysely'
import type { JsonResponse, MessagingPump, Route } from '@hospital/messaging'
import { ContractViolation } from '@hospital/contracts'
import type { ReadModelDatabase } from './database.ts'
import { NotProjectable, UnknownEntry, rebuild } from './projections/patient-history.ts'
import { patientHistory } from './queries.ts'

export function translateReadModelError(error: unknown): JsonResponse | null {
  if (error instanceof NotProjectable || error instanceof ContractViolation) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof UnknownEntry) {
    // 409 e não 500: o pedido está bem formado e o estado é que não permite —
    // a projeção recebeu um fato sobre uma entrada que ela nunca viu. A
    // resolução é humana, e o código tem de distinguir isso de um defeito do
    // processo para quem lê o log não confundir as duas coisas.
    return { status: 409, body: { error: { name: error.name, message: error.message } } }
  }
  return null
}

export interface ReadModelRouteDependencies {
  readonly database: Kysely<ReadModelDatabase>
  readonly pump: MessagingPump<ReadModelDatabase>
  /** Avança a projeção e devolve o relatório. Ver `service.ts`. */
  readonly drive: () => Promise<unknown>
  /** O atraso, em eventos. Ver `service.ts` e o ADR-005. */
  readonly status: () => Promise<unknown>
  /** Quantas consultas o driver executou desde que o processo subiu. */
  readonly readsSoFar: () => number
}

export function readModelRoutes(dependencies: ReadModelRouteDependencies): readonly Route[] {
  const { database } = dependencies
  return [
    {
      method: 'GET',
      path: '/health',
      handler: async () => ({ status: 200, body: { service: 'readmodel', status: 'up' } }),
    },
    {
      // A ROTA QUE FECHA A NARRATIVA DA §7.3. Uma requisição, um serviço de
      // pé, uma leitura no banco.
      method: 'GET',
      path: '/patients/:id/history',
      handler: async (request) => ({
        status: 200,
        body: await patientHistory(database, request.params['id'] ?? ''),
      }),
    },
    {
      // O ATRASO, EM EVENTOS. Nunca em milissegundos — a mesma manobra que o
      // plano do WebSocket fixou: quando a pergunta é temporal, a unidade é
      // discreta.
      method: 'GET',
      path: '/internal/projection/status',
      handler: async () => ({ status: 200, body: await dependencies.status() }),
    },
    {
      // QUANTAS LEITURAS O DRIVER EXECUTOU. É daqui que
      // `benchmark/patient-history/` tira `readsToAnswer`, por diferença em
      // volta da chamada — contado pelo Kysely, não pelo medidor.
      method: 'GET',
      path: '/internal/projection/reads',
      handler: async () => ({ status: 200, body: { reads: dependencies.readsSoFar() } }),
    },
    {
      method: 'POST',
      path: '/internal/projection/rebuild',
      handler: async () => ({ status: 200, body: await rebuild(database) }),
    },
    {
      // O MESMO CAMINHO DOS OUTROS SERVIÇOS, e ele faz as DUAS metades: drena
      // a fila para o journal e aplica o journal à tabela. Separá-las em duas
      // rotas daria ao operador uma forma de deixar o modelo com o fato
      // guardado e não aplicado, que é um estado que nada neste repositório
      // sabe diagnosticar.
      method: 'POST',
      path: '/internal/messaging/pump',
      handler: async () => ({ status: 200, body: await dependencies.drive() }),
    },
  ]
}
