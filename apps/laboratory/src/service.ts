// A RAIZ DE COMPOSIÇÃO DO LABORATÓRIO.
//
// Tudo o que o serviço precisa é construído aqui e passado à mão: o banco
// (como `laboratory_app`), o relógio, a fábrica de identidade e o hub de
// notificação. Não há contêiner de injeção de dependência — ver o comentário
// no topo de `websocket-server.ts` para o que isso significa para a exceção
// "gateway registrado pela classe" que o plano desta fase traz.
//
// ───────────────────────────────────────────────────────────────────────────
// TRÊS PORTAS, TRÊS SUPERFÍCIES, E CADA UMA RESPONDE UMA PERGUNTA DIFERENTE.
//
//   4030 REST      — a leitura rasa e o comando. É o que o fan-out da §7.3
//                    consome e é por onde o laudo é emitido.
//   4032 GraphQL   — a VISÃO COMPOSTA de um exame, escopo de um serviço, e ela
//                    nasce com DataLoader por causa do N+1 que o repositório
//                    irmão mediu.
//   4033 WebSocket — "resultado pronto", empurrado para quem assinou.
//
// A 4031 (gRPC) ESTÁ NA TABELA DE PORTAS DO PLANO E **NÃO É ABERTA AQUI**. O
// Laboratório não recebe comando de outro serviço nesta fase — não há nada
// para um contrato forte carregar —, e abrir uma porta gRPC sem chamador seria
// declarar uma capacidade que o repositório não tem. O gRPC do sistema é o da
// Farmácia, e é dele que a matriz de conformidade da Fase 3b tira o quarto
// transporte.
//
// ───────────────────────────────────────────────────────────────────────────
// ESTE SERVIÇO NÃO TEM OUTBOX, NEM INBOX, NEM FILA — e a ausência é decisão.
//
// Os outros dois têm porque participam da SAGA DE PRESCRIÇÃO: eles trocam
// fatos entre si, com reentrega, deduplicação e dead-letter. O Laboratório não
// participa dela. O único fato que ele publica — "resultado pronto" — vai para
// um CLIENTE por WebSocket, que é a decisão da §7.1, e não para um serviço por
// AMQP. Declarar um outbox aqui seria infraestrutura sem consumidor, e
// dependência declarada sem consumidor é promessa de capacidade que o
// repositório não tem — a mesma regra pela qual `amqplib` e Kysely ficaram
// fora da Fase 0.
//
// O CUSTO ESTÁ DECLARADO em `packages/contracts/src/laboratory-notifications.ts`:
// a entrega é por processo, e a segunda réplica não receberia. O gatilho para
// pôr o broker no meio é a segunda réplica.
import type { Server } from 'node:http'
import {
  clockFromEnvironment,
  closeServer,
  createJsonServer,
  listen,
  SequenceIdFactory,
  type Clock,
} from '@hospital/messaging'
import type { Environment } from '@hospital/persistence'
import { readTlsMaterial } from '@hospital/security'
import type { Kysely } from 'kysely'
import type { Pool } from 'pg'
import { openLaboratoryDatabase, type LaboratoryDatabase } from './database.ts'
import type { LaboratoryDependencies } from './dependencies.ts'
import { createGraphQLEndpoint, type GraphQLEndpoint, type GraphQLOptions } from './graphql-server.ts'
import { laboratoryRoutes, translateLaboratoryError } from './http-server.ts'
import { ResultNotificationHub } from './notifications.ts'
import { startNotificationEndpoint, type NotificationEndpoint } from './websocket-server.ts'

export interface LaboratoryPorts {
  readonly http: number
  readonly graphql: number
  readonly notifications: number
}

export function laboratoryPortsFrom(environment: Environment): LaboratoryPorts {
  return {
    http: port(environment, 'LABORATORY_HTTP_PORT'),
    graphql: port(environment, 'LABORATORY_GRAPHQL_PORT'),
    notifications: port(environment, 'LABORATORY_WS_PORT'),
  }
}

function port(environment: Environment, variable: string): number {
  const raw = environment[variable]
  const value = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(
      `${variable} must be a TCP port and is "${raw ?? ''}". There is no default port in this ` +
        'code: a port written in a fallback is a port nobody reviews.',
    )
  }
  return value
}

export interface StartedLaboratory {
  readonly httpPort: number
  readonly graphqlPort: number
  readonly notificationPort: number
  readonly database: Kysely<LaboratoryDatabase>
  readonly hub: ResultNotificationHub
  readonly dependencies: LaboratoryDependencies
  readonly graphql: GraphQLEndpoint
  stop(): Promise<void>
}

export interface LaboratoryOverrides {
  readonly clock?: Clock
  /** Repassado ao endpoint GraphQL. Só o spec do N+1 passa alguma coisa aqui. */
  readonly graphql?: GraphQLOptions
}

export async function startLaboratory(
  environment: Environment,
  overrides: LaboratoryOverrides = {},
): Promise<StartedLaboratory> {
  const ports = laboratoryPortsFrom(environment)
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])
  const connection: { pool: Pool; database: Kysely<LaboratoryDatabase> } =
    openLaboratoryDatabase(environment)

  const hub = new ResultNotificationHub()
  const dependencies: LaboratoryDependencies = {
    database: connection.database,
    clock,
    examIds: new SequenceIdFactory('exam_number', 'EXM-', 5),
    reportIds: new SequenceIdFactory('report_number', 'RPT-', 5),
    hub,
  }

  // TLS NAS TRÊS SUPERFÍCIES, OU EM NENHUMA. Com `HOSPITAL_TLS_DIR` ligado, a
  // 4030, a 4032 e a 4033 atendem TLS; sem ele, as três ficam em texto claro.
  // Metade das portas criptografada seria a configuração que alguém acha que
  // está protegida e não está — e o gateway, que fala com as três, escolhe o
  // esquema por UMA linha (ver `upstreams.ts`).
  const tls = readTlsMaterial(environment, 'laboratory')

  const graphql: GraphQLEndpoint = await createGraphQLEndpoint(connection.database, {
    ...(overrides.graphql ?? {}),
    ...(tls === null ? {} : { tls: { key: tls.key, cert: tls.cert } }),
  })
  const graphqlAddress = await listen(graphql.server, ports.graphql)

  const notifications: NotificationEndpoint = await startNotificationEndpoint(
    hub,
    ports.notifications,
    tls === null ? null : { key: tls.key, cert: tls.cert },
  )

  const httpServer: Server = createJsonServer({
    routes: laboratoryRoutes(connection.database, dependencies),
    translateError: translateLaboratoryError,
    ...(tls === null ? {} : { tls: { key: tls.key, cert: tls.cert } }),
  })
  const httpAddress = await listen(httpServer, ports.http)

  return {
    httpPort: httpAddress.port,
    graphqlPort: graphqlAddress.port,
    notificationPort: notifications.port,
    database: connection.database,
    hub,
    dependencies,
    graphql,
    stop: async (): Promise<void> => {
      await closeServer(httpServer)
      await notifications.stop()
      await graphql.stop()
      await closeServer(graphql.server)
      await connection.database.destroy()
    },
  }
}
