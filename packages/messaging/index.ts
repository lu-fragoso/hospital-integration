// A superfície pública do pacote de mensageria.
//
// Ele carrega o outbox transacional, o inbox com deduplicação, a sessão de
// broker e o relógio injetado. O relógio mora AQUI e não num pacote próprio
// porque este é o primeiro consumidor dele — o outbox precisa de um instante
// para `occurred_at` e o inbox para `received_at` — e um pacote criado para
// uma interface de um método seria estrutura sem conteúdo. Quando a Fase 2
// trouxer `packages/saga`, que também precisa dele, a promoção é um `export`
// que muda de arquivo.
export {
  clockFromEnvironment,
  isoUtc,
  CountingClock,
  SystemClock,
  type Clock,
} from './src/clock.ts'
export { CountingIdFactory, SequenceIdFactory, type IdFactory } from './src/identity.ts'
export {
  appendToOutbox,
  readPendingOutbox,
  OutboxRelay,
  type EventPublisher,
  type OutboxRecord,
  type OutboxTick,
  type PendingEvent,
  type RelayOptions,
} from './src/outbox.ts'
export {
  claimMessage,
  countProcessed,
  processOnce,
  type InboxClaim,
  type OnceResult,
} from './src/inbox.ts'
export {
  brokerUrlFromEnvironment,
  topologyPrefixOf,
  BrokerSession,
  MissingBrokerConfiguration,
  type BrokerEnvironment,
  type DeliveredMessage,
  type QueueBinding,
} from './src/broker.ts'
export {
  readDelivery,
  QueueConsumer,
  type ConsumerOptions,
  type DeliveryHandler,
  type DrainReport,
} from './src/consumer.ts'
export { MessagingPump, PumpDidNotSettle, type PumpReport } from './src/pump.ts'
export {
  closeServer,
  createJsonServer,
  listen,
  matchRoute,
  readJsonBody,
  type ErrorTranslator,
  type JsonHandler,
  type JsonRequest,
  type JsonResponse,
  type JsonServerOptions,
  type Route,
} from './src/http.ts'
export type { SqlExecutor } from './src/sql-executor.ts'
