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
  ForwardPathStopped,
  MedicationNotInCatalogue,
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
  prescriptionFlowHandler,
  prescriptionFlowQueue,
  FULFILMENT_CONSUMER,
  PRESCRIPTION_FLOW_QUEUE_BASE,
  PRESCRIPTION_FLOW_ROUTING_KEYS,
  type ForwardPathDependencies,
} from './src/forward-path.ts'
export {
  createPharmacyClient,
  PharmacyCommandFailed,
  type PharmacyCommandClient,
  type ReserveStockRequest,
} from './src/pharmacy-client.ts'
export {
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
  translateEhrError,
  type EhrRouteDependencies,
} from './src/http-server.ts'
export {
  ehrHttpPortFrom,
  pharmacyAddressFrom,
  startEhr,
  type StartedEhr,
} from './src/service.ts'
