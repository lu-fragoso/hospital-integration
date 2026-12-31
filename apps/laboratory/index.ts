// A superfície pública do serviço de Laboratório.
//
// Ela existe para os TESTES, para o benchmark da §7.3 e para a demonstração,
// que sobem o serviço como processo filho ou o exercitam em processo. Nenhum
// outro serviço importa este pacote: a comunicação entre serviços atravessa
// HTTP, gRPC e o broker, nunca um import — e é a regra
// `services-do-not-import-each-other` do `dependency-cruiser` que mantém isso
// verdadeiro em vez da disciplina de quem escreve.
export {
  openLaboratoryDatabase,
  type AnalytesTable,
  type ExamsTable,
  type LaboratoryConnection,
  type LaboratoryDatabase,
  type MeasurementsTable,
  type PanelsTable,
  type ReportsTable,
} from './src/database.ts'
export {
  ExamAlreadyReported,
  MeasurementsDoNotMatchThePanel,
  MeasurementValueIsNotDecimal,
  UnknownExam,
} from './src/errors.ts'
export {
  graphqlPost,
  graphqlQuery,
  subscribeToPatient,
  GraphQLRefused,
  NotificationNeverArrived,
  SubscriptionRefused,
  type GraphQLBody,
  type GraphQLClientOptions,
  type GraphQLOutcome,
  type SubscribedSocket,
  type SubscribeOptions,
} from './src/client.ts'
export {
  createGraphQLEndpoint,
  type GraphQLEndpoint,
  type GraphQLOptions,
} from './src/graphql-server.ts'
export { createLoaders, type LaboratoryLoaders, type LoaderOptions } from './src/loaders.ts'
export { ResultNotificationHub, type NotificationSink } from './src/notifications.ts'
export {
  LaboratoryRepository,
  type AnalyteRow,
  type ExamRow,
  type MeasurementRow,
  type PanelRow,
  type ReportRow,
} from './src/repository.ts'
export {
  compareDecimal,
  isWithinReferenceRange,
  laboratoryResolvers,
  toScaledInteger,
  type LaboratoryGraphQLContext,
} from './src/resolvers.ts'
export {
  emitReport,
  type EmitReportCommand,
  type EmitReportOutcome,
  type ReportedMeasurement,
  type ReportEmissionDependencies,
} from './src/report-emission.ts'
export { examOf, examsOfPatient, ownerOfExam, type ExamSummary } from './src/queries.ts'
export type { LaboratoryDependencies } from './src/dependencies.ts'
export {
  requestExam,
  PAYLOAD_VERSION,
  UnknownPanel,
  type ExamRequestDependencies,
  type RequestExamCommand,
  type RequestExamOutcome,
} from './src/exam-request.ts'
export {
  laboratoryRoutes,
  parseEmitReportBody,
  parseRequestExamBody,
  translateLaboratoryError,
} from './src/http-server.ts'
export {
  laboratoryPortsFrom,
  startLaboratory,
  type LaboratoryOverrides,
  type LaboratoryPorts,
  type StartedLaboratory,
} from './src/service.ts'
export {
  startNotificationEndpoint,
  type NotificationEndpoint,
} from './src/websocket-server.ts'

// ───────────────────────────────────────────────────────────────────────────
// AS CONSULTAS CANÔNICAS SUBIRAM PARA O CONTRATO NA FASE 3b.
//
// Elas eram declaradas aqui porque três consumidores as usavam. Agora são
// quatro, e o quarto é o `apps/gateway` — que NÃO PODE importar este pacote
// (`services-do-not-import-each-other`). Mais do que isso: no gateway elas
// deixaram de ser conveniência e viraram mecanismo de segurança, a LISTA DE
// CONSULTAS PERMITIDAS que impede um documento com o identificador embutido de
// contradizer a variável que o gateway autorizou. O motivo inteiro está em
// `packages/contracts/src/laboratory-graphql.ts`.
//
// A reexportação mantém o nome por onde os três consumidores daqui já
// entravam, e continua havendo UMA declaração.
export { COMPOSED_EXAM_LIST_QUERY, COMPOSED_EXAM_QUERY } from '@hospital/contracts'
