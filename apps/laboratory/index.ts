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
  type GraphQLBody,
  type GraphQLOutcome,
  type SubscribedSocket,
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
export { examOf, examsOfPatient, type ExamSummary } from './src/queries.ts'
export type { LaboratoryDependencies } from './src/dependencies.ts'
export {
  requestExam,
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

/**
 * A CONSULTA COMPOSTA, declarada uma vez.
 *
 * Ela mora aqui e não dentro de um teste porque três consumidores a usam — o
 * spec do GraphQL, o spec do N+1 e `scripts/demo-laboratory.ts` — e três
 * cópias de uma consulta é como duas delas passam a medir outra coisa. É esta
 * a "visão composta de um exame" que a §7.1 cita: exame, painel, analitos,
 * laudo e medições, numa ida só.
 */
export const COMPOSED_EXAM_QUERY = `query ComposedExam($id: ID!) {
  exam(id: $id) {
    id
    patientId
    status
    requestedOn
    panel { code name specimen analytes { code name unit referenceLow referenceHigh } }
    report {
      id
      conclusion
      signedBy
      reportedOn
      measurements { value withinReferenceRange analyte { code name unit } }
    }
  }
}`

/**
 * A MESMA visão, sobre a LISTA de exames de um paciente.
 *
 * É a consulta em que o N+1 aparece: cada item resolve `panel`, `analytes`,
 * `report` e `measurements`, e sem lote cada um deles é uma ida ao banco por
 * exame.
 */
export const COMPOSED_EXAM_LIST_QUERY = `query ComposedExams($patientId: ID!) {
  exams(patientId: $patientId) {
    id
    status
    panel { code name analytes { code } }
    report { id measurements { value withinReferenceRange } }
  }
}`
