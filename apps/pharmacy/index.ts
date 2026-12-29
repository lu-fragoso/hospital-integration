// A superfície pública do serviço de Farmácia.
//
// Ela existe para os TESTES e para o benchmark da §7.3, que sobem o serviço
// como processo filho ou o exercitam em processo. Nenhum outro serviço importa
// este pacote: a comunicação entre serviços atravessa gRPC e o broker, nunca
// um import — e é a regra de dependência do `dependency-cruiser` que mantém
// isso verdadeiro em vez da disciplina de quem escreve.
export {
  openPharmacyDatabase,
  type DispensationsTable,
  type PharmacyConnection,
  type PharmacyDatabase,
  type ReservationItemsTable,
  type ReservationsTable,
  type StockItemsTable,
} from './src/database.ts'
export {
  InsufficientStock,
  ReservationAlreadyConsumed,
  UnknownMedication,
  UnknownReservation,
} from './src/errors.ts'
export {
  confirmDispensation,
  reserveStock,
  CONFIRM_DISPENSATION_CONSUMER,
  PAYLOAD_VERSION,
  RESERVE_STOCK_CONSUMER,
  type ConfirmDispensationCommand,
  type ConfirmDispensationOutcome,
  type FulfilmentDependencies,
  type RequestedItem,
  type ReserveStockCommand,
  type ReserveStockOutcome,
} from './src/fulfilment.ts'
export {
  dispensationsFor,
  reservationOf,
  stockOf,
  type DispensationView,
  type ReservationView,
  type StockView,
} from './src/queries.ts'
export {
  createPharmacyGrpcServer,
  pharmacyServiceDefinition,
  startGrpcServer,
  statusCodeFor,
  stopGrpcServer,
} from './src/grpc-server.ts'
export { idsFrom, pharmacyRoutes, translatePharmacyError } from './src/http-server.ts'
export { pharmacyPortsFrom, startPharmacy, type PharmacyPorts, type StartedPharmacy } from './src/service.ts'
