// O CLIENTE gRPC DO MEDIADOR PARA A FARMÁCIA.
//
// ELE MUDOU DE DONO NA FASE 2. Na Fase 1 este arquivo vivia em `apps/ehr`: o
// Prontuário abria o canal na subida e emitia os dois comandos da Farmácia em
// sequência, o que significa que a ordem da saga morava dentro dele. Agora
// quem chama a Farmácia é o MEDIADOR, e o Prontuário não sabe que ela existe.
// Mover o arquivo é o diff que mostra isso.
//
// Ele carrega o MESMO `.proto`, com as MESMAS opções, pelo mesmo módulo que o
// servidor usa (`@hospital/contracts`). É o ponto do plano sobre o monorepo:
// mudar um campo do contrato e os dois lados no mesmo commit, com o
// `tsc --noEmit` da raiz cruzando os dois numa execução só. Um consumidor
// esquecido quebra o build.
//
// AS QUATRO OPERAÇÕES são os quatro passos que a Farmácia executa: dois para a
// frente e duas compensações. O cliente não distingue umas das outras, e não
// deve: para ele são quatro comandos.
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
  type CancelDispensationRequestWire,
  type CancelDispensationResponseWire,
  type ConfirmDispensationRequestWire,
  type ConfirmDispensationResponseWire,
  type ReleaseReservationRequestWire,
  type ReleaseReservationResponseWire,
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
  ReleaseReservation: UnaryCall<ReleaseReservationRequestWire, ReleaseReservationResponseWire>
  CancelDispensation: UnaryCall<CancelDispensationRequestWire, CancelDispensationResponseWire>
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
  releaseReservation(request: {
    readonly sagaId: string
    readonly reservationId: string
  }): Promise<{ readonly reservationId: string; readonly alreadyApplied: boolean }>
  cancelDispensation(request: {
    readonly sagaId: string
    readonly dispensationId: string
  }): Promise<{ readonly dispensationId: string; readonly alreadyApplied: boolean }>
  close(): void
}

function asPharmacyClient(client: grpc.Client): RawPharmacyClient {
  return client as RawPharmacyClient
}

export function createPharmacyClient(
  address: string,
  /**
   * A CA INTERNA, quando TLS está ligado. `null` é texto claro.
   *
   * A Fase 1 escreveu aqui "sem TLS, como o servidor: a rede do compose é a
   * fronteira desta fase". A Fase 3 ligou TLS, e a confiança passa a ser
   * EXPLÍCITA: `createSsl(ca)` com a CA gerada na subida, nunca o armazém do
   * sistema — que não conhece esta raiz e, se conhecesse, aceitaria qualquer
   * certificado público no lugar do da Farmácia.
   */
  certificateAuthority: string | null = null,
): PharmacyCommandClient {
  const definition = loadPharmacyPackageDefinition()
  const service = definition[PHARMACY_SERVICE_NAME]
  if (service === undefined) {
    throw new Error(`${PHARMACY_SERVICE_NAME} is not in pharmacy.proto`)
  }
  const Constructor = grpc.makeClientConstructor(
    service as grpc.ServiceDefinition,
    'PharmacyCommandService',
  )
  const credentials =
    certificateAuthority === null
      ? grpc.credentials.createInsecure()
      : grpc.credentials.createSsl(Buffer.from(certificateAuthority, 'utf8'))
  const client = asPharmacyClient(new Constructor(address, credentials))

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
    releaseReservation: async (request) => {
      const response = await call('ReleaseReservation', client.ReleaseReservation, {
        saga_id: request.sagaId,
        reservation_id: request.reservationId,
      })
      return {
        reservationId: response.reservation_id,
        alreadyApplied: response.already_applied,
      }
    },
    cancelDispensation: async (request) => {
      const response = await call('CancelDispensation', client.CancelDispensation, {
        saga_id: request.sagaId,
        dispensation_id: request.dispensationId,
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
