// A superfície pública do mediador.
//
// Para os testes, que o sobem como processo filho ou o exercitam em processo.
// Nenhum serviço importa este pacote — e a regra `services-do-not-import-each-other`
// do `dependency-cruiser` o mantém verdadeiro: o mediador fala com o
// Prontuário por REST e com a Farmácia por gRPC, nunca por import.
export {
  openOrchestrationDatabase,
  type OrchestrationConnection,
  type OrchestrationDatabase,
} from './src/database.ts'
export {
  createPharmacyClient,
  PharmacyCommandFailed,
  type PharmacyCommandClient,
  type ReserveStockRequest,
} from './src/pharmacy-client.ts'
export {
  remoteEhrPort,
  remotePharmacyPort,
  EhrCommandUnavailable,
} from './src/remote-ports.ts'
export {
  orchestratorRoutes,
  parsePrescriptionRequest,
  translateOrchestratorError,
  type OrchestratorRouteDependencies,
} from './src/http-server.ts'
export {
  ehrBaseUrlFrom,
  orchestratorHttpPortFrom,
  pharmacyAddressFrom,
  startOrchestrator,
  type StartedOrchestrator,
} from './src/service.ts'
