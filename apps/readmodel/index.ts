// A superfície pública do modelo de leitura.
//
// Ela existe para os TESTES, para o benchmark da §7.3 e para a demonstração.
// Nenhum serviço importa este pacote, e nenhum pacote deste repositório o
// importa: a comunicação atravessa HTTP e o broker, nunca um import — e é a
// regra `services-do-not-import-each-other` do `dependency-cruiser` que mantém
// isso verdadeiro em vez da disciplina de quem escreve.
export {
  openReadModelDatabase,
  type PatientHistoryTable,
  type ProjectionJournalTable,
  type ProjectionStateTable,
  type ReadModelConnection,
  type ReadModelDatabase,
} from './src/database.ts'
export {
  appendToJournal,
  applyEvent,
  applyPending,
  assertProjectable,
  journalPosition,
  readModelQueue,
  rebuild,
  NotProjectable,
  UnknownEntry,
  PATIENT_HISTORY_PROJECTION,
  PROJECTED_EVENTS,
  READ_MODEL_CONSUMER,
  READ_MODEL_QUEUE_BASE,
  type ApplyReport,
  type JournalAppend,
  type JournalEnvelope,
  type JournalPosition,
  type RebuildReport,
} from './src/projections/patient-history.ts'
export {
  patientHistory,
  type HistoryEntry,
  type PatientHistoryView,
} from './src/queries.ts'
export {
  readModelRoutes,
  translateReadModelError,
  type ReadModelRouteDependencies,
} from './src/http-server.ts'
export {
  readModelHttpPortFrom,
  startReadModel,
  type DriveReport,
  type ProjectionStatus,
  type StartedReadModel,
} from './src/service.ts'
