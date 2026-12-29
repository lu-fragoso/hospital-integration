// A RAIZ DE COMPOSIÇÃO DO PRONTUÁRIO.
//
// Tudo injetado, nada construído dentro da lógica: o banco como `ehr_app`, o
// relógio, as quatro fábricas de identidade, o cliente gRPC da Farmácia e a
// sessão de broker. É a condição para o benchmark da §7.3 subir o serviço com
// um relógio fixo e obter o mesmo `results.json` duas vezes.
//
// A FILA É DECLARADA NA SUBIDA, com os dois bindings de que o caminho para a
// frente precisa. Declarar fila e binding na subida do consumidor — e não num
// script de infraestrutura — é o que faz "o serviço sobe e funciona" ser
// verdade numa máquina limpa.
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
  QueueConsumer,
  SequenceIdFactory,
  type Clock,
} from '@hospital/messaging'
import type { Environment } from '@hospital/persistence'
import type { Kysely } from 'kysely'
import { openEhrDatabase, type EhrDatabase } from './database.ts'
import { ehrRoutes, translateEhrError } from './http-server.ts'
import {
  prescriptionFlowHandler,
  prescriptionFlowQueue,
  PRESCRIPTION_FLOW_ROUTING_KEYS,
} from './forward-path.ts'
import { createPharmacyClient, type PharmacyCommandClient } from './pharmacy-client.ts'
import type { IssueDependencies } from './issue-prescription.ts'

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(
      `${variable} is not set. The EHR is configured by environment only — a default written in ` +
        'this file would be a value nobody reviews.',
    )
  }
  return value
}

export function ehrHttpPortFrom(environment: Environment): number {
  const raw = required(environment, 'EHR_HTTP_PORT')
  const value = Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`EHR_HTTP_PORT must be a TCP port and is "${raw}"`)
  }
  return value
}

/** `host:port` do gRPC da Farmácia, como este processo a alcança. */
export function pharmacyAddressFrom(environment: Environment): string {
  return `${required(environment, 'PHARMACY_GRPC_HOST')}:${required(environment, 'PHARMACY_GRPC_PORT')}`
}

export interface StartedEhr {
  readonly httpPort: number
  readonly queue: string
  readonly database: Kysely<EhrDatabase>
  readonly issue: IssueDependencies
  readonly pharmacy: PharmacyCommandClient
  readonly pump: MessagingPump<EhrDatabase>
  stop(): Promise<void>
}

export async function startEhr(
  environment: Environment,
  overrides: { readonly clock?: Clock } = {},
): Promise<StartedEhr> {
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])
  const connection = openEhrDatabase(environment)

  const queue = prescriptionFlowQueue(environment)
  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    topologyPrefixOf(environment),
  )
  await broker.declareExchange()
  await broker.declareQueue({ queue, routingKeys: PRESCRIPTION_FLOW_ROUTING_KEYS })

  const pharmacy = createPharmacyClient(pharmacyAddressFrom(environment))
  const eventIds = new SequenceIdFactory('event_number', 'EVT-EHR-', 5)
  const patientIds = new SequenceIdFactory('patient_number', 'PAT-', 4)

  const issue: IssueDependencies = {
    database: connection.database,
    clock,
    prescriptionIds: new SequenceIdFactory('prescription_number', 'PRE-', 5),
    sagaIds: new SequenceIdFactory('saga_number', 'SAGA-', 5),
    eventIds,
  }

  const relay = new OutboxRelay(connection.database, broker.publisher(), clock)
  const consumer = new QueueConsumer(
    broker,
    queue,
    'ehr.prescription-flow',
    prescriptionFlowHandler({ database: connection.database, pharmacy, clock, eventIds }),
  )
  const pump = new MessagingPump(relay, [consumer])

  const httpServer: Server = createJsonServer({
    routes: ehrRoutes({ database: connection.database, issue, patientIds, clock, pump }),
    translateError: translateEhrError,
  })
  const address = await listen(httpServer, ehrHttpPortFrom(environment))

  return {
    httpPort: address.port,
    queue,
    database: connection.database,
    issue,
    pharmacy,
    pump,
    stop: async (): Promise<void> => {
      await closeServer(httpServer)
      pharmacy.close()
      await broker.close()
      await connection.database.destroy()
    },
  }
}
