// A RAIZ DE COMPOSIÇÃO DA FARMÁCIA.
//
// Tudo o que o serviço precisa é construído aqui e injetado: o banco (como
// `pharmacy_app`), o relógio, as fábricas de identidade e a sessão de broker.
// Nenhum módulo de negócio constrói uma dependência própria — é o que torna o
// relógio e os identificadores substituíveis sem tocar na lógica, e é a
// condição para o benchmark da §7.3 regenerar byte a byte.
//
// O SERVIÇO NÃO TEM CONSUMIDOR DE FILA NESTA FASE, e a ausência é decisão:
// a Farmácia recebe COMANDO por gRPC e PUBLICA eventos; ela não reage a
// evento de ninguém. Declarar uma fila para ela agora seria declarar um
// assinante que não existe. O inbox dela, esse sim, é usado — pela
// idempotência dos dois comandos, que é o que o próprio `.proto` promete.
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
  SequenceIdFactory,
  type Clock,
} from '@hospital/messaging'
import type { Environment } from '@hospital/persistence'
import type { Kysely } from 'kysely'
import type { Pool } from 'pg'
import { openPharmacyDatabase, type PharmacyDatabase } from './database.ts'
import { pharmacyRoutes, translatePharmacyError } from './http-server.ts'
import { createPharmacyGrpcServer, startGrpcServer, stopGrpcServer } from './grpc-server.ts'
import type { FulfilmentDependencies } from './fulfilment.ts'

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

  const dependencies: FulfilmentDependencies = {
    database: connection.database,
    clock,
    reservationIds: new SequenceIdFactory('reservation_number', 'RSV-', 5),
    dispensationIds: new SequenceIdFactory('dispensation_number', 'DSP-', 5),
    eventIds: new SequenceIdFactory('event_number', 'EVT-PHA-', 5),
  }

  const relay = new OutboxRelay(connection.database, broker.publisher(), clock)
  const pump = new MessagingPump(relay, [])

  const grpcServer: grpc.Server = createPharmacyGrpcServer(dependencies)
  const boundGrpcPort = await startGrpcServer(grpcServer, ports.grpc)

  const httpServer: Server = createJsonServer({
    routes: pharmacyRoutes(connection.database, pump),
    translateError: translatePharmacyError,
  })
  const address = await listen(httpServer, ports.http)

  return {
    httpPort: address.port,
    grpcPort: boundGrpcPort,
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
