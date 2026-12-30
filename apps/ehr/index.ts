// A superfície pública do serviço de Prontuário.
//
// Para os testes e para o benchmark da §7.3. Nenhum outro serviço importa este
// pacote — a comunicação entre serviços atravessa gRPC e o broker, nunca um
// import, e é a regra de dependência do `dependency-cruiser` que mantém isso
// verdadeiro em vez da disciplina de quem escreve.
export {
  decimal,
  openEhrDatabase,
  type DrugInteractionsTable,
  type EhrConnection,
  type EhrDatabase,
  type HealthPlanCoverageTable,
  type MedicationsTable,
  type PatientAllergiesTable,
  type PatientsTable,
  type PractitionersTable,
  type PrescriptionItemsTable,
  type PrescriptionsTable,
} from './src/database.ts'
export {
  MedicationNotInCatalogue,
  PrescriptionNotPending,
  UnknownPatient,
  UnknownPractitioner,
  UnknownPrescription,
} from './src/errors.ts'
export {
  loadPrescribingContext,
  SECOND_PRESCRIBER_THRESHOLD_DAYS,
  type EhrExecutor,
} from './src/prescribing-context.ts'
export {
  issuePrescription,
  PAYLOAD_VERSION,
  type IssueDependencies,
  type IssuedPrescription,
  type IssuePrescriptionCommand,
  type PrescriptionLineRequest,
} from './src/issue-prescription.ts'
export {
  ehrSagaQueue,
  EHR_SAGA_CONSUMER,
  EHR_SAGA_QUEUE_BASE,
} from './src/saga-reactions.ts'
export { ehrSagaPort } from './src/saga-port.ts'
export {
  markPrescriptionFulfilled,
  markPrescriptionUnfulfilled,
  MARK_FULFILLED_CONSUMER,
  MARK_UNFULFILLED_CONSUMER,
  type MarkFulfilledCommand,
  type MarkUnfulfilledCommand,
  type OutcomeDependencies,
  type OutcomeResult,
} from './src/fulfilment-commands.ts'
export {
  ownerOfPrescription,
  patientOf,
  prescriptionOf,
  prescriptionsOf,
  registerPatient,
  type PatientView,
  type PrescriptionItemView,
  type PrescriptionView,
  type RegisterPatientCommand,
} from './src/queries.ts'
export {
  ehrRoutes,
  parseIssueCommand,
  stepOfEhrRoute,
  translateEhrError,
  SAGA_STEP_ROUTES,
  type EhrRouteDependencies,
} from './src/http-server.ts'
export { ehrHttpPortFrom, startEhr, type StartedEhr } from './src/service.ts'
