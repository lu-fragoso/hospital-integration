// A RAIZ DE COMPOSIÇÃO DO PRONTUÁRIO.
//
// Tudo injetado, nada construído dentro da lógica: o banco como `ehr_app`, o
// relógio, as fábricas de identidade e a sessão de broker. É a condição para o
// benchmark da §7.3 subir o serviço com um relógio fixo e obter o mesmo
// `results.json` duas vezes.
//
// O PRONTUÁRIO NÃO TEM MAIS CLIENTE DA FARMÁCIA, e a ausência é o resultado
// mais visível da Fase 2. Na Fase 1 ele abria um canal gRPC na subida e emitia
// os dois comandos da Farmácia em sequência — a ordem da saga morava aqui.
// Agora ele não sabe que a Farmácia existe: ou o mediador o chama, ou ele
// reage a eventos que não dizem quem os publicou. Quem tem o cliente gRPC é
// `apps/orchestrator`, que é o processo cujo trabalho É conhecer a sequência.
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
import {
  directInvocation,
  ehrLocalPorts,
  faultInjectingBeforeHandler,
  faultInjectingStepInvocation,
  faultInjectionEnabledIn,
  faultInjectionRoutes,
  reactedEvents,
  sagaReactionHandler,
  EHR_REACTIONS,
  FaultPlan,
  type StepInvocation,
} from '@hospital/saga'
import type { Environment } from '@hospital/persistence'
import { readTlsMaterial } from '@hospital/security'
import type { Kysely } from 'kysely'
import { openEhrDatabase, type EhrDatabase } from './database.ts'
import { ehrRoutes, stepOfEhrRoute, translateEhrError } from './http-server.ts'
import { ehrSagaQueue, EHR_SAGA_CONSUMER } from './saga-reactions.ts'
import { ehrSagaPort } from './saga-port.ts'
import type { OutcomeDependencies } from './fulfilment-commands.ts'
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

export interface StartedEhr {
  readonly httpPort: number
  readonly queue: string
  readonly database: Kysely<EhrDatabase>
  readonly issue: IssueDependencies
  readonly outcomes: OutcomeDependencies
  readonly pump: MessagingPump<EhrDatabase>
  stop(): Promise<void>
}

export async function startEhr(
  environment: Environment,
  overrides: { readonly clock?: Clock } = {},
): Promise<StartedEhr> {
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])
  const connection = openEhrDatabase(environment)

  const queue = ehrSagaQueue(environment)
  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    topologyPrefixOf(environment),
  )
  await broker.declareExchange()
  await broker.declareDeadLetter()
  await broker.declareQueue({
    queue,
    routingKeys: reactedEvents(EHR_REACTIONS),
    deadLetter: true,
  })

  const eventIds = new SequenceIdFactory('event_number', 'EVT-EHR-', 5)
  const patientIds = new SequenceIdFactory('patient_number', 'PAT-', 4)

  const issue: IssueDependencies = {
    database: connection.database,
    clock,
    prescriptionIds: new SequenceIdFactory('prescription_number', 'PRE-', 5),
    sagaIds: new SequenceIdFactory('saga_number', 'SAGA-', 5),
    eventIds,
  }

  const outcomes: OutcomeDependencies = { database: connection.database, clock, eventIds }

  // O PLANO DE INJEÇÃO DE FALHA DESTE PROCESSO. Um só, consultado por DOIS
  // limites de transporte: o gancho `beforeHandler` do servidor JSON (como o
  // mediador chega aqui) e o middleware do consumidor AMQP (como a coreografia
  // chega aqui).
  const faultPlan = new FaultPlan(faultInjectionEnabledIn(environment))
  const invoke: StepInvocation = faultInjectingStepInvocation(
    faultPlan,
    directInvocation(ehrLocalPorts(ehrSagaPort(outcomes))),
  )

  const relay = new OutboxRelay(connection.database, broker.publisher(), clock)
  const consumer = new QueueConsumer(
    broker,
    queue,
    EHR_SAGA_CONSUMER,
    sagaReactionHandler({
      database: connection.database,
      clock,
      eventIds,
      invoke,
      reactions: EHR_REACTIONS,
    }),
  )
  const pump = new MessagingPump(relay, [consumer])

  // TLS, QUANDO O AMBIENTE O LIGA. `readTlsMaterial` devolve `null` com
  // `HOSPITAL_TLS_DIR` ausente — texto claro, que é o que a suíte e o
  // benchmark usam — e LANÇA se a variável estiver presente e o arquivo
  // faltar. Não há meio-termo: "tenta TLS e serve em claro se não achar" é
  // como um ambiente roda sem criptografia durante meses.
  const tls = readTlsMaterial(environment, 'ehr')
  const httpServer: Server = createJsonServer({
    routes: [
      ...ehrRoutes({ database: connection.database, issue, outcomes, patientIds, clock, pump }),
      ...faultInjectionRoutes(faultPlan),
    ],
    translateError: translateEhrError,
    beforeHandler: faultInjectingBeforeHandler(faultPlan, stepOfEhrRoute),
    ...(tls === null ? {} : { tls: { key: tls.key, cert: tls.cert } }),
  })
  const address = await listen(httpServer, ehrHttpPortFrom(environment))

  return {
    httpPort: address.port,
    queue,
    database: connection.database,
    issue,
    outcomes,
    pump,
    stop: async (): Promise<void> => {
      await closeServer(httpServer)
      await broker.close()
      await connection.database.destroy()
    },
  }
}
