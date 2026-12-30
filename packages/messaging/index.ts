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
  DEAD_LETTER_EXCHANGE,
  DEAD_LETTER_QUEUE,
  MissingBrokerConfiguration,
  type BrokerEnvironment,
  type DeliveredMessage,
  type QueueBinding,
} from './src/broker.ts'
export {
  readDelivery,
  QueueConsumer,
  type ConsumerOptions,
  type DeliveryDecision,
  type DeliveryHandler,
  type DrainReport,
} from './src/consumer.ts'
// O ADAPTADOR EM PROCESSO NÃO É REEXPORTADO AQUI, e a ausência é o que torna
// a regra de dependência da Fase 2 capaz de proibir o que ela promete.
//
// Se ele saísse por este índice, qualquer `import { BrokerSession } from
// '@hospital/messaging'` ALCANÇARIA o barramento em processo pelo barril — e a
// regra `compensation-specs-do-not-use-the-in-process-bus`, que é de
// alcançabilidade, ficaria vermelha sobre código legítimo. A saída fácil seria
// afrouxá-la para "import direto apenas", que é como ela deixaria de proibir o
// caso real: um helper no meio do caminho.
//
// Quem precisa dele entra pelo subcaminho `@hospital/messaging/in-process`,
// declarado no `exports` do `package.json`, e isso aparece no diff de quem
// importar.
export { MessagingPump, PumpDidNotSettle, type PumpReport } from './src/pump.ts'
export {
  closeServer,
  createJsonServer,
  listen,
  matchRoute,
  readJsonBody,
  type BeforeHandler,
  type ErrorTranslator,
  type JsonHandler,
  type JsonRequest,
  type JsonResponse,
  type JsonServerOptions,
  type Route,
  type TlsCredentials,
} from './src/http.ts'
export {
  httpCall,
  jsonCall,
  HttpCallFailed,
  type HttpRequestOptions,
  type HttpResponse,
  type JsonOutcome,
} from './src/http-client.ts'
export type { SqlExecutor } from './src/sql-executor.ts'
