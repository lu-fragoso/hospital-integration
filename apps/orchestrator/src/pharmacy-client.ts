// O CLIENTE gRPC DO PRONTUÁRIO PARA A FARMÁCIA.
//
// Ele carrega o MESMO `.proto`, com as MESMAS opções, pelo mesmo módulo que o
// servidor usa (`@hospital/contracts`). É o ponto do plano sobre o monorepo:
// mudar um campo do contrato e os dois lados no mesmo commit, com o
// `tsc --noEmit` da raiz cruzando os dois numa execução só. Um consumidor
// esquecido quebra o build.
//
// O ÚNICO CAST DESTE ARQUIVO está em `asPharmacyClient`, e ele é declarado:
// `makeClientConstructor` devolve um construtor cujos métodos são montados em
// tempo de execução a partir da definição de serviço, e o TypeScript não tem
// como conhecê-los. A alternativa seria gerar stubs num passo de build — e
// este repositório roda TypeScript sem passo de build de propósito. O que
// protege o cast é `packages/contracts/pharmacy-proto.spec.ts`, que assere que
// o serviço tem exatamente estes dois métodos e que os números de campo são os
// pinados.
import * as grpc from '@grpc/grpc-js'
import {
  loadPharmacyPackageDefinition,
  PHARMACY_SERVICE_NAME,
  type ConfirmDispensationRequestWire,
  type ConfirmDispensationResponseWire,
  type ReserveStockRequestWire,
  type ReserveStockResponseWire,
} from '@hospital/contracts'

type UnaryCall<Request, Response> = (
  request: Request,
  callback: (error: grpc.ServiceError | null, response?: Response) => void,
) => void

interface RawPharmacyClient extends grpc.Client {
  ReserveStock: UnaryCall<ReserveStockRequestWire, ReserveStockResponseWire>
  ConfirmDispensation: UnaryCall<ConfirmDispensationRequestWire, ConfirmDispensationResponseWire>
}

/** O erro de um comando recusado, com o CÓDIGO e não só a mensagem. */
export class PharmacyCommandFailed extends Error {
  constructor(
    readonly step: string,
    readonly code: grpc.status,
    readonly detail: string,
  ) {
    super(`${step} was refused by the pharmacy with ${grpc.status[code]}: ${detail}`)
    this.name = 'PharmacyCommandFailed'
  }
}

export interface ReserveStockRequest {
  readonly sagaId: string
  readonly prescriptionId: string
  readonly items: readonly { readonly medicationId: string; readonly quantity: number }[]
}

/**
 * `alreadyApplied` em cada resultado existe porque o identificador devolvido é
 * o mesmo num reenvio e numa primeira chamada — é isso que torna o comando
 * idempotente — e sem o campo quem chama não teria como saber que a
 * deduplicação atuou. Entrega duplicada é o comportamento NORMAL de um outbox
 * com confirmação em pelo menos uma vez.
 */
export interface PharmacyCommandClient {
  reserveStock(
    request: ReserveStockRequest,
  ): Promise<{ readonly reservationId: string; readonly alreadyApplied: boolean }>
  confirmDispensation(request: {
    readonly sagaId: string
    readonly reservationId: string
  }): Promise<{ readonly dispensationId: string; readonly alreadyApplied: boolean }>
  close(): void
}

function asPharmacyClient(client: grpc.Client): RawPharmacyClient {
  return client as RawPharmacyClient
}

export function createPharmacyClient(address: string): PharmacyCommandClient {
  const definition = loadPharmacyPackageDefinition()
  const service = definition[PHARMACY_SERVICE_NAME]
  if (service === undefined) {
    throw new Error(`${PHARMACY_SERVICE_NAME} is not in pharmacy.proto`)
  }
  const Constructor = grpc.makeClientConstructor(
    service as grpc.ServiceDefinition,
    'PharmacyCommandService',
  )
  // Sem TLS, como o servidor: a rede do compose é a fronteira desta fase.
  const client = asPharmacyClient(new Constructor(address, grpc.credentials.createInsecure()))

  function call<Request, Response>(
    step: string,
    method: UnaryCall<Request, Response>,
    request: Request,
  ): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      method.call(client, request, (error, response) => {
        if (error !== null) {
          reject(new PharmacyCommandFailed(step, error.code ?? grpc.status.UNKNOWN, error.details))
          return
        }
        if (response === undefined) {
          reject(new PharmacyCommandFailed(step, grpc.status.INTERNAL, 'no response and no error'))
          return
        }
        resolve(response)
      })
    })
  }

  return {
    reserveStock: async (request) => {
      const response = await call('ReserveStock', client.ReserveStock, {
        saga_id: request.sagaId,
        prescription_id: request.prescriptionId,
        items: request.items.map((item) => ({
          medication_id: item.medicationId,
          quantity: item.quantity,
        })),
      })
      return {
        reservationId: response.reservation_id,
        alreadyApplied: response.already_applied,
      }
    },
    confirmDispensation: async (request) => {
      const response = await call('ConfirmDispensation', client.ConfirmDispensation, {
        saga_id: request.sagaId,
        reservation_id: request.reservationId,
      })
      return {
        dispensationId: response.dispensation_id,
        alreadyApplied: response.already_applied,
      }
    },
    close: (): void => {
      client.close()
    },
  }
}
