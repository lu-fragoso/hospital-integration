// A RAIZ DE COMPOSIÇÃO DO MEDIADOR.
//
// Ele é um PROCESSO, e é isso que separa este repositório de um diagrama. A
// §7.2 pede duas variantes de saga comparadas por depurabilidade; se a
// orquestração vivesse dentro de um teste, a comparação seria entre um
// processo e uma função. Aqui ela é entre dois processos que atravessam a
// mesma rede.
//
// O QUE ELE TEM: um banco próprio (`saga_app`, schema `saga`), um relógio
// injetado, duas fábricas de identidade, um cliente gRPC da Farmácia, um
// cliente HTTP do Prontuário, e um relay de outbox cujo publicador é a
// DEAD-LETTER EXCHANGE.
//
// POR QUE O RELAY DELE PUBLICA NA DLX E NÃO NO EXCHANGE DE EVENTOS. Porque a
// ÚNICA coisa que o mediador grava no outbox dele é o registro
// `saga.compensation.failed` — o que ele manda para o mesmo destino em que
// uma compensação coreografada recusada vai parar. Ele não publica evento de
// negócio: quem publica fato é quem o produz, e o mediador não produz fato
// nenhum, ele comanda.
//
// O QUE ELE NÃO TEM: fila e inbox. O mediador não consome evento de ninguém, e
// declarar uma fila para ele seria declarar um assinante que não existe —
// "quem precisa conhecer quem" é precisamente o que esta fase mede.
import type { Server } from 'node:http'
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
import { ORCHESTRATION_SAGA_PREFIX } from '@hospital/saga'
import { SagaMediator } from '@hospital/saga/orchestration'
import type { Environment } from '@hospital/persistence'
import type { Kysely } from 'kysely'
import { openOrchestrationDatabase, type OrchestrationDatabase } from './database.ts'
import { orchestratorRoutes, translateOrchestratorError } from './http-server.ts'
import { remoteEhrPort, remotePharmacyPort } from './remote-ports.ts'

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(
      `${variable} is not set. The orchestrator is configured by environment only — a default ` +
        'written in this file would be a value nobody reviews.',
    )
  }
  return value
}

export function orchestratorHttpPortFrom(environment: Environment): number {
  const raw = required(environment, 'ORCHESTRATOR_HTTP_PORT')
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`ORCHESTRATOR_HTTP_PORT must be a TCP port and is "${raw}"`)
  }
  return value
}

export function ehrBaseUrlFrom(environment: Environment): string {
  return `http://${required(environment, 'EHR_HTTP_HOST')}:${required(environment, 'EHR_HTTP_PORT')}`
}

export function pharmacyAddressFrom(environment: Environment): string {
  return `${required(environment, 'PHARMACY_GRPC_HOST')}:${required(environment, 'PHARMACY_GRPC_PORT')}`
}

export interface StartedOrchestrator {
  readonly httpPort: number
  readonly database: Kysely<OrchestrationDatabase>
  readonly mediator: SagaMediator<OrchestrationDatabase>
  readonly pump: MessagingPump<OrchestrationDatabase>
  stop(): Promise<void>
}

export async function startOrchestrator(
  environment: Environment,
  overrides: { readonly clock?: Clock } = {},
): Promise<StartedOrchestrator> {
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])
  const connection = openOrchestrationDatabase(environment)

  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    topologyPrefixOf(environment),
  )
  await broker.declareExchange()
  await broker.declareDeadLetter()

  const pharmacy = remotePharmacyPort(pharmacyAddressFrom(environment))
  const mediator = new SagaMediator<OrchestrationDatabase>({
    database: connection.database,
    clock,
    sagaIds: new SequenceIdFactory('saga_number', ORCHESTRATION_SAGA_PREFIX, 5),
    eventIds: new SequenceIdFactory('event_number', 'EVT-SAG-', 5),
    ports: { ehr: remoteEhrPort(ehrBaseUrlFrom(environment)), pharmacy },
  })

  const relay = new OutboxRelay(connection.database, broker.deadLetterPublisher(), clock)
  const pump = new MessagingPump(relay, [])

  const httpServer: Server = createJsonServer({
    routes: orchestratorRoutes({ mediator, pump }),
    translateError: translateOrchestratorError,
  })
  const address = await listen(httpServer, orchestratorHttpPortFrom(environment))

  return {
    httpPort: address.port,
    database: connection.database,
    mediator,
    pump,
    stop: async (): Promise<void> => {
      await closeServer(httpServer)
      pharmacy.close()
      await broker.close()
      await connection.database.destroy()
    },
  }
}
