// A RAIZ DE COMPOSIÇÃO DO MODELO DE LEITURA.
//
// O quinto processo do compose, e o primeiro que não é um serviço de negócio
// nem infraestrutura de saga: ele é o LADO DE LEITURA. Não tem domínio, não
// recebe comando, não publica evento. Ele consome do broker, grava num schema
// próprio com role próprio, e responde uma pergunta.
//
// ───────────────────────────────────────────────────────────────────────────
// ELE NÃO ALCANÇA NENHUM DOS TRÊS SERVIÇOS — nem pelo banco, nem por HTTP.
//
// Pelo banco: `readmodel_app` não tem `USAGE` em `ehr`, `pharmacy` nem
// `laboratory` (migration 000), e `role-isolation.spec.ts` assere as três
// negações com `42501`. Por HTTP: não há cliente de serviço nenhum neste
// processo, e `services-do-not-import-each-other` do `dependency-cruiser`
// impede que apareça um import.
//
// A consequência é a propriedade que o benchmark mede: com os TRÊS serviços
// mortos, este processo continua respondendo o histórico completo do paciente.
// Ele não fica CERTO — fica ATRASADO, e o atraso é publicado em eventos. Essa
// é a troca que o ADR-005 registra.
//
// ───────────────────────────────────────────────────────────────────────────
// O CONSUMO É DRENADO POR CHAMADA, como em todo o resto deste repositório.
//
// Nenhum `setInterval`, nenhum `sleep`, nenhum `channel.consume` permanente.
// `POST /internal/messaging/pump` drena a fila para o journal e aplica o
// journal à tabela. Um caminho só — o mesmo que a suíte, o benchmark e o
// container usam —, porque dois caminhos é como o que o CI exercita passa a
// divergir do que o desenvolvedor roda.
//
// E É ISSO QUE TORNA A INCONSISTÊNCIA DEMONSTRÁVEL. Um consumidor permanente
// convergiria sozinho, em algum momento que nenhum teste consegue pinar, e a
// prova de que o modelo FICA ATRASADO viraria uma corrida. Aqui a convergência
// é um ato: logo depois da escrita o modelo está atrasado, e ele só converge
// quando alguém o aciona.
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
  type Clock,
  type DeliveredMessage,
  type DrainReport,
} from '@hospital/messaging'
import type { Environment } from '@hospital/persistence'
import { readTlsMaterial } from '@hospital/security'
import type { Kysely } from 'kysely'
import { openReadModelDatabase, type ReadModelDatabase } from './database.ts'
import { readModelRoutes, translateReadModelError } from './http-server.ts'
import {
  appendToJournal,
  applyPending,
  journalPosition,
  readModelQueue,
  PROJECTED_EVENTS,
  READ_MODEL_CONSUMER,
  type ApplyReport,
} from './projections/patient-history.ts'

export function readModelHttpPortFrom(environment: Environment): number {
  const raw = environment['READMODEL_HTTP_PORT']
  const value = raw === undefined ? Number.NaN : Number.parseInt(raw, 10)
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(
      `READMODEL_HTTP_PORT must be a TCP port and is "${raw ?? ''}". There is no default port in ` +
        'this code: a port written in a fallback is a port nobody reviews.',
    )
  }
  return value
}

/**
 * O ATRASO DO MODELO DE LEITURA, em eventos.
 *
 * Duas parcelas, e as duas são contagens:
 *
 *   `queueDepth` — fatos que o broker já tem e esta projeção ainda não pegou;
 *   `journalHead - appliedPosition` — fatos que ela já pegou e ainda não
 *   aplicou.
 *
 * `eventsBehind` é a soma. NENHUM MILISSEGUNDO entra nesta conta, e isso não é
 * preciosismo: a unidade discreta é o que permite a um teste asserir "está
 * atrasado" sem esperar, e é a mesma manobra que "O problema do tempo" fixou
 * no plano do WebSocket.
 *
 * O QUE ESTE NÚMERO NÃO VÊ, e vai dito: um fato que ainda esteja no OUTBOX de
 * um serviço, publicado pela aplicação e não publicado pelo relay, também é
 * atraso — e esta conta não o enxerga, porque `readmodel_app` não alcança o
 * schema de serviço nenhum. É a mesma fronteira que o repositório inteiro
 * demonstra, aparecendo na própria medição do atraso.
 */
export interface ProjectionStatus {
  readonly projection: string
  readonly eventsBehind: number
  readonly queueDepth: number
  readonly journalHead: number
  readonly appliedPosition: number
  readonly whatThisCountDoesNotSee: string
}

export interface DriveReport {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly deadLettered: readonly string[]
  readonly rounds: number
  readonly projection: ApplyReport
}

export interface StartedReadModel {
  readonly httpPort: number
  readonly queue: string
  readonly database: Kysely<ReadModelDatabase>
  readonly pump: MessagingPump<ReadModelDatabase>
  /** Drena a fila para o journal e aplica o journal. As duas metades, sempre. */
  drive(): Promise<DriveReport>
  status(): Promise<ProjectionStatus>
  /** Quantas consultas o Kysely executou desde a subida. Contador, não log. */
  reads(): number
  stop(): Promise<void>
}

/**
 * O RELAY QUE NÃO PUBLICA NADA.
 *
 * `MessagingPump` recebe um relay e uma lista de consumidores. Este schema não
 * tem `outbox` — o modelo de leitura consome e não publica —, então o relay
 * daqui é um que não tem de onde ler. Ele existe para que o pump seja o MESMO
 * `MessagingPump` dos outros serviços, com o mesmo laço por exaustão e o mesmo
 * teto de rodadas, em vez de um segundo laço escrito só para cá.
 */
class EmptyRelay extends OutboxRelay<ReadModelDatabase> {
  override async drain(): Promise<readonly string[]> {
    return []
  }
}

export async function startReadModel(
  environment: Environment,
  overrides: { readonly clock?: Clock } = {},
): Promise<StartedReadModel> {
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])

  // O CONTADOR DE LEITURAS. Ele é incrementado pelo KYSELY, a cada consulta
  // que o driver executa — não pelo código da consulta. É a diferença entre
  // contar o que aconteceu e contar o que o autor acha que aconteceu, e é o
  // que torna `readsToAnswer` do benchmark uma medição.
  let reads = 0
  const connection = openReadModelDatabase(environment, {
    onQuery: (): void => {
      reads += 1
    },
  })

  const queue = readModelQueue(environment)
  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    topologyPrefixOf(environment),
  )
  await broker.declareExchange()
  await broker.declareDeadLetter()
  await broker.declareQueue({ queue, routingKeys: PROJECTED_EVENTS, deadLetter: true })

  const consumer = new QueueConsumer(
    broker,
    queue,
    READ_MODEL_CONSUMER,
    async (message: DeliveredMessage) => {
      // O HANDLER GRAVA NO JOURNAL E SÓ. A aplicação acontece depois, uma vez
      // por drenagem, em vez de uma vez por mensagem: aplicar dentro do
      // handler faria cada mensagem abrir a sua transação sobre a linha de
      // estado, e duas mensagens da mesma drenagem disputariam o mesmo
      // `FOR UPDATE`.
      await appendToJournal(connection.database, clock, message)
    },
  )
  const pump = new MessagingPump(
    new EmptyRelay(connection.database, { publish: async (): Promise<void> => undefined }, clock),
    [consumer],
  )

  const drive = async (): Promise<DriveReport> => {
    const report = await pump.run()
    const projection = await applyPending(connection.database)
    return { ...report, projection }
  }

  const status = async (): Promise<ProjectionStatus> => {
    const position = await journalPosition(connection.database)
    const queueDepth = await broker.depth(queue)
    return {
      projection: 'patient_history',
      eventsBehind: queueDepth + (position.head - position.applied),
      queueDepth,
      journalHead: position.head,
      appliedPosition: position.applied,
      whatThisCountDoesNotSee:
        'a fact still sitting in a service outbox, written by the application and not yet ' +
        'published by its relay, is behind too — and this count cannot see it, because ' +
        'readmodel_app reaches no service schema',
    }
  }

  const tls = readTlsMaterial(environment, 'readmodel')
  const httpServer: Server = createJsonServer({
    routes: readModelRoutes({
      database: connection.database,
      pump,
      drive,
      status,
      readsSoFar: () => reads,
    }),
    translateError: translateReadModelError,
    ...(tls === null ? {} : { tls: { key: tls.key, cert: tls.cert } }),
  })
  const address = await listen(httpServer, readModelHttpPortFrom(environment))

  return {
    httpPort: address.port,
    queue,
    database: connection.database,
    pump,
    drive,
    status,
    reads: () => reads,
    stop: async (): Promise<void> => {
      await closeServer(httpServer)
      await broker.close()
      await connection.database.destroy()
    },
  }
}

export type { DrainReport }
