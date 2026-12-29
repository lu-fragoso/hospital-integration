// O SERVIDOR gRPC DA FARMÁCIA — a porta 4021 do plano.
//
// É aqui que a escolha de transporte da §7.1 vira código: a prescrição que
// atravessa a fronteira EHR → Farmácia é um COMANDO, e o contrato recusa em
// tempo de compilação uma chamada que um `POST` com corpo solto aceitaria. A
// justificativa é contrato forte, geração de stub e payload binário menor —
// NÃO latência, e `docs/traceability.json` tem um guarda que recusa a palavra.
//
// A DEFINIÇÃO DE SERVIÇO VEM DA `PackageDefinition` DIRETO, pela chave
// `hospital.pharmacy.v1.PharmacyCommandService`. É a mesma chave que
// `packages/contracts/pharmacy-proto.spec.ts` assere existir, e o mesmo objeto
// que o cliente do Prontuário usa — um `loadPackageDefinition` com navegação
// por propriedade daria o mesmo resultado por um caminho que o teste não
// cobre.
//
// TRADUÇÃO DE ERRO. Cada erro da Farmácia vira um código de status gRPC
// nomeado. Devolver tudo como `UNKNOWN` faria o chamador ter de ler mensagem
// para decidir o que fazer, e mensagem muda com redação.
import * as grpc from '@grpc/grpc-js'
import {
  loadPharmacyPackageDefinition,
  PHARMACY_SERVICE_NAME,
  type ConfirmDispensationRequestWire,
  type ConfirmDispensationResponseWire,
  type ReserveStockRequestWire,
  type ReserveStockResponseWire,
} from '@hospital/contracts'
import {
  confirmDispensation,
  reserveStock,
  type FulfilmentDependencies,
} from './fulfilment.ts'
import {
  InsufficientStock,
  ReservationAlreadyConsumed,
  UnknownMedication,
  UnknownReservation,
} from './errors.ts'

export function pharmacyServiceDefinition(): grpc.ServiceDefinition {
  const definition = loadPharmacyPackageDefinition()
  const service = definition[PHARMACY_SERVICE_NAME]
  if (service === undefined) {
    throw new Error(`${PHARMACY_SERVICE_NAME} is not in pharmacy.proto`)
  }
  return service as grpc.ServiceDefinition
}

export function statusCodeFor(error: unknown): grpc.status {
  if (error instanceof InsufficientStock) return grpc.status.FAILED_PRECONDITION
  if (error instanceof ReservationAlreadyConsumed) return grpc.status.FAILED_PRECONDITION
  if (error instanceof UnknownMedication) return grpc.status.NOT_FOUND
  if (error instanceof UnknownReservation) return grpc.status.NOT_FOUND
  return grpc.status.UNKNOWN
}

function fail(error: unknown): grpc.ServiceError {
  const serviceError = new Error(
    error instanceof Error ? error.message : String(error),
  ) as grpc.ServiceError
  serviceError.code = statusCodeFor(error)
  serviceError.name = error instanceof Error ? error.name : 'Error'
  serviceError.details = serviceError.message
  serviceError.metadata = new grpc.Metadata()
  return serviceError
}

export function createPharmacyGrpcServer(dependencies: FulfilmentDependencies): grpc.Server {
  const server = new grpc.Server()
  server.addService(pharmacyServiceDefinition(), {
    ReserveStock: (
      call: grpc.ServerUnaryCall<ReserveStockRequestWire, ReserveStockResponseWire>,
      callback: grpc.sendUnaryData<ReserveStockResponseWire>,
    ): void => {
      reserveStock(dependencies, {
        sagaId: call.request.saga_id,
        prescriptionId: call.request.prescription_id,
        items: call.request.items.map((item) => ({
          medicationId: item.medication_id,
          quantity: item.quantity,
        })),
      }).then(
        (outcome) =>
          callback(null, {
            reservation_id: outcome.reservationId,
            already_applied: outcome.alreadyApplied,
          }),
        (error: unknown) => callback(fail(error)),
      )
    },
    ConfirmDispensation: (
      call: grpc.ServerUnaryCall<ConfirmDispensationRequestWire, ConfirmDispensationResponseWire>,
      callback: grpc.sendUnaryData<ConfirmDispensationResponseWire>,
    ): void => {
      confirmDispensation(dependencies, {
        sagaId: call.request.saga_id,
        reservationId: call.request.reservation_id,
      }).then(
        (outcome) =>
          callback(null, {
            dispensation_id: outcome.dispensationId,
            already_applied: outcome.alreadyApplied,
          }),
        (error: unknown) => callback(fail(error)),
      )
    },
  })
  return server
}

export async function startGrpcServer(
  server: grpc.Server,
  port: number,
  host = '0.0.0.0',
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.bindAsync(
      `${host}:${port}`,
      // Sem TLS: a rede do compose é a fronteira desta fase, e TLS entre
      // processos é assunto da Fase 3, declarado como não construído até lá.
      grpc.ServerCredentials.createInsecure(),
      (error, bound) => (error === null ? resolve(bound) : reject(error)),
    )
  })
}

export async function stopGrpcServer(server: grpc.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.tryShutdown(() => resolve())
  })
}
