// A RAIZ DE COMPOSIÇÃO DA FARMÁCIA.
//
// Tudo o que o serviço precisa é construído aqui e injetado: o banco (como
// `pharmacy_app`), o relógio, as fábricas de identidade e a sessão de broker.
// Nenhum módulo de negócio constrói uma dependência própria — é o que torna o
// relógio e os identificadores substituíveis sem tocar na lógica, e é a
// condição para o benchmark da §7.3 regenerar byte a byte.
//
// AGORA A FARMÁCIA TEM FILA, e é a Fase 2 que a trouxe. Ela continua
// recebendo COMANDO por gRPC — é assim que o mediador a conduz — e passou a
// REAGIR A EVENTO, que é como ela participa da coreografia. As duas coisas
// convivem no mesmo processo de propósito: é o que torna as duas variantes
// comparáveis sem recompilar nada, e o consumidor ignora as sagas orquestradas
// olhando o prefixo do identificador.
//
// A FILA É DECLARADA COM DEAD-LETTER EXCHANGE. É o que faz uma compensação
// que o consumidor recusa sem requeue ser ROTEADA PELO BROKER para a DLQ em
// vez de descartada — e é por isso que o plano escolheu RabbitMQ.
import type { Server } from 'node:http'
import type * as grpc from '@grpc/grpc-js'
import {
  brokerUrlFromEnvironment,
  clockFromEnvironment,
  closeServer,
  createJsonServer,
  listen,
  topologyPrefixOf,
  BrokerSession,
  MessagingPump,
  OutboxRelay,
  QueueConsumer,
  SequenceIdFactory,
  type Clock,
} from '@hospital/messaging'
import {
  directInvocation,
  faultInjectingStepInvocation,
  faultInjectionEnabledIn,
  faultInjectionRoutes,
  pharmacyLocalPorts,
  reactedEvents,
  sagaReactionHandler,
  FaultPlan,
  PHARMACY_REACTIONS,
  type StepInvocation,
} from '@hospital/saga'
import type { Environment } from '@hospital/persistence'
import { readTlsMaterial } from '@hospital/security'
import type { Kysely } from 'kysely'
import type { Pool } from 'pg'
import { openPharmacyDatabase, type PharmacyDatabase } from './database.ts'
import { pharmacyRoutes, translatePharmacyError } from './http-server.ts'
import { createPharmacyGrpcServer, startGrpcServer, stopGrpcServer } from './grpc-server.ts'
import type { FulfilmentDependencies } from './fulfilment.ts'
import { pharmacySagaPort } from './saga-port.ts'
import { pharmacySagaQueue, PHARMACY_SAGA_CONSUMER } from './saga-reactions.ts'

export interface PharmacyPorts {
  readonly http: number
  readonly grpc: number
}

export function pharmacyPortsFrom(environment: Environment): PharmacyPorts {
  return { http: port(environment, 'PHARMACY_HTTP_PORT'), grpc: port(environment, 'PHARMACY_GRPC_PORT') }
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

export interface StartedPharmacy {
  readonly httpPort: number
  readonly grpcPort: number
  readonly queue: string
  readonly database: Kysely<PharmacyDatabase>
  readonly dependencies: FulfilmentDependencies
  readonly pump: MessagingPump<PharmacyDatabase>
  stop(): Promise<void>
}

export async function startPharmacy(
  environment: Environment,
  overrides: { readonly clock?: Clock } = {},
): Promise<StartedPharmacy> {
  const ports = pharmacyPortsFrom(environment)
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])
  const connection: { pool: Pool; database: Kysely<PharmacyDatabase> } =
    openPharmacyDatabase(environment)

  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    topologyPrefixOf(environment),
  )
  await broker.declareExchange()
  await broker.declareDeadLetter()
  const queue = pharmacySagaQueue(environment)
  await broker.declareQueue({
    queue,
    routingKeys: reactedEvents(PHARMACY_REACTIONS),
    deadLetter: true,
  })

  const dependencies: FulfilmentDependencies = {
    database: connection.database,
    clock,
    reservationIds: new SequenceIdFactory('reservation_number', 'RSV-', 5),
    dispensationIds: new SequenceIdFactory('dispensation_number', 'DSP-', 5),
    eventIds: new SequenceIdFactory('event_number', 'EVT-PHA-', 5),
  }

  // O PLANO DE INJEÇÃO DE FALHA DESTE PROCESSO. Um só, consultado por DOIS
  // limites de transporte: o interceptor do servidor gRPC (como o mediador
  // chega aqui) e o middleware do consumidor AMQP (como a coreografia chega
  // aqui). Um plano por limite seria dois lugares para registrar a mesma
  // falha, e um cenário acabaria registrando no errado.
  const faultPlan = new FaultPlan(faultInjectionEnabledIn(environment))
  const ports_ = pharmacyLocalPorts(pharmacySagaPort(dependencies))
  const invoke: StepInvocation = faultInjectingStepInvocation(
    faultPlan,
    directInvocation(ports_),
  )

  const relay = new OutboxRelay(connection.database, broker.publisher(), clock)
  const consumer = new QueueConsumer(
    broker,
    queue,
    PHARMACY_SAGA_CONSUMER,
    sagaReactionHandler({
      database: connection.database,
      clock,
      eventIds: dependencies.eventIds,
      invoke,
      reactions: PHARMACY_REACTIONS,
    }),
  )
  const pump = new MessagingPump(relay, [consumer])

  // Ver o comentário equivalente no Prontuário: TLS é ligado por ambiente, e
  // a ausência da variável é texto claro declarado, nunca um fallback.
  const tls = readTlsMaterial(environment, 'pharmacy')

  const grpcServer: grpc.Server = createPharmacyGrpcServer(dependencies, faultPlan)
  const boundGrpcPort = await startGrpcServer(
    grpcServer,
    ports.grpc,
    '0.0.0.0',
    tls === null ? null : { key: tls.key, cert: tls.cert },
  )

  const httpServer: Server = createJsonServer({
    routes: [...pharmacyRoutes(connection.database, pump), ...faultInjectionRoutes(faultPlan)],
    translateError: translatePharmacyError,
    ...(tls === null ? {} : { tls: { key: tls.key, cert: tls.cert } }),
  })
  const address = await listen(httpServer, ports.http)

  return {
    httpPort: address.port,
    grpcPort: boundGrpcPort,
    queue,
    database: connection.database,
    dependencies,
    pump,
    stop: async (): Promise<void> => {
      await closeServer(httpServer)
      await stopGrpcServer(grpcServer)
      await broker.close()
      await connection.database.destroy()
    },
  }
}
