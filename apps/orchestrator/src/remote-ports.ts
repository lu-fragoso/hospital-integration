// AS PORTAS REMOTAS — a mesma interface dos serviços, do outro lado da rede.
//
// É aqui que a orquestração paga o preço que a coreografia não paga: toda
// chamada atravessa processo. O Prontuário por REST (os comandos de desfecho
// de receita), a Farmácia por gRPC (a decisão de transporte da §7.1).
//
// A TRADUÇÃO DE ERRO É O PONTO DELICADO, e ela tem de chegar à MESMA conclusão
// que a porta local do serviço chegaria:
//
//   * gRPC: `FAILED_PRECONDITION`, `NOT_FOUND` e `INVALID_ARGUMENT` são RECUSA
//     DE REGRA — o serviço respondeu, e respondeu não. `UNAVAILABLE` e
//     qualquer outro código são transporte, e se tentam de novo.
//   * HTTP: 4xx é recusa de regra, 5xx é transporte. O `503` que o Prontuário
//     devolve quando a falha é injetada cai no segundo grupo, que é exatamente
//     onde ele tem de cair.
//
// Se as duas traduções discordassem, um cenário de compensação se comportaria
// de um jeito na orquestração e de outro na coreografia — e a comparação da
// §7.2 passaria a medir a diferença entre dois tratamentos de erro.
import * as grpc from '@grpc/grpc-js'
import { jsonCall } from '@hospital/messaging'
import { StepRefused, type EhrPort, type PharmacyPort, type StepName } from '@hospital/saga'
import { createPharmacyClient, PharmacyCommandFailed } from './pharmacy-client.ts'

/** A chamada ao Prontuário não voltou, ou voltou 5xx. Transporte, não regra. */
export class EhrCommandUnavailable extends Error {
  constructor(
    readonly step: StepName,
    readonly detail: string,
  ) {
    super(`${step} could not be delivered to the EHR: ${detail}`)
    this.name = 'EhrCommandUnavailable'
  }
}

const REFUSAL_CODES: readonly grpc.status[] = [
  grpc.status.FAILED_PRECONDITION,
  grpc.status.NOT_FOUND,
  grpc.status.INVALID_ARGUMENT,
  grpc.status.ALREADY_EXISTS,
]

function translateGrpc(step: StepName, error: unknown): never {
  if (error instanceof PharmacyCommandFailed && REFUSAL_CODES.includes(error.code)) {
    throw new StepRefused(step, error.detail)
  }
  throw error
}

export function remotePharmacyPort(
  address: string,
  certificateAuthority: string | null = null,
): PharmacyPort & { close(): void } {
  const client = createPharmacyClient(address, certificateAuthority)
  return {
    reserveStock: async (command) => {
      try {
        const reserved = await client.reserveStock({
          sagaId: command.sagaId,
          prescriptionId: command.prescriptionId,
          items: command.items.map((item) => ({
            medicationId: item.medicationId,
            quantity: item.quantity,
          })),
        })
        return { reservationId: reserved.reservationId }
      } catch (error) {
        return translateGrpc('ReserveStock', error)
      }
    },
    confirmDispensation: async (command) => {
      try {
        const confirmed = await client.confirmDispensation(command)
        return { dispensationId: confirmed.dispensationId }
      } catch (error) {
        return translateGrpc('ConfirmDispensation', error)
      }
    },
    releaseReservation: async (command) => {
      try {
        await client.releaseReservation(command)
      } catch (error) {
        return translateGrpc('ReleaseReservation', error)
      }
    },
    cancelDispensation: async (command) => {
      try {
        await client.cancelDispensation(command)
      } catch (error) {
        return translateGrpc('CancelDispensation', error)
      }
    },
    close: () => {
      client.close()
    },
  }
}

interface JsonOutcome {
  readonly status: number
  readonly body: unknown
}

/**
 * O POST ao Prontuário.
 *
 * `jsonCall` e não `fetch`, desde a Fase 3: com TLS ligado, a pergunta "em
 * qual autoridade certificadora este cliente confia?" tem de ser respondida
 * POR CHAMADA — a CA é gerada na subida e não está no armazém do sistema. O
 * `fetch` do Node só aceita isso por um objeto interno do runtime;
 * `node:https` aceita `ca` como opção. Ver `packages/messaging/src/http-client.ts`.
 */
async function post(
  baseUrl: string,
  path: string,
  body: unknown,
  certificateAuthority: string | null,
): Promise<JsonOutcome> {
  const outcome = await jsonCall(`${baseUrl}${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    ...(certificateAuthority === null ? {} : { ca: certificateAuthority }),
  })
  return { status: outcome.status, body: outcome.body }
}

function messageOf(outcome: JsonOutcome): string {
  const body = outcome.body
  if (body !== null && typeof body === 'object' && 'error' in body) {
    const error = (body as { error?: { message?: unknown } }).error
    if (typeof error?.message === 'string') return error.message
  }
  return JSON.stringify(outcome.body)
}

function translateHttp(step: StepName, outcome: JsonOutcome): never {
  if (outcome.status >= 400 && outcome.status < 500) {
    throw new StepRefused(step, messageOf(outcome))
  }
  throw new EhrCommandUnavailable(step, `HTTP ${outcome.status}: ${messageOf(outcome)}`)
}

export function remoteEhrPort(
  baseUrl: string,
  certificateAuthority: string | null = null,
): EhrPort {
  return {
    createPrescription: async (command) => {
      const outcome = await post(
        baseUrl,
        '/prescriptions',
        { ...command.request, sagaId: command.sagaId },
        certificateAuthority,
      )
      if (outcome.status !== 201) translateHttp('CreatePrescription', outcome)
      const body = outcome.body as { prescriptionId?: unknown }
      if (typeof body.prescriptionId !== 'string') {
        throw new EhrCommandUnavailable('CreatePrescription', 'the answer carried no prescription id')
      }
      return { prescriptionId: body.prescriptionId }
    },
    markPrescriptionFulfilled: async (command) => {
      const outcome = await post(
        baseUrl,
        `/prescriptions/${encodeURIComponent(command.prescriptionId)}/fulfilment`,
        { sagaId: command.sagaId, dispensationId: command.dispensationId },
        certificateAuthority,
      )
      if (outcome.status !== 200) translateHttp('MarkPrescriptionFulfilled', outcome)
    },
    markPrescriptionUnfulfilled: async (command) => {
      const outcome = await post(
        baseUrl,
        `/prescriptions/${encodeURIComponent(command.prescriptionId)}/unfulfilment`,
        { sagaId: command.sagaId, reason: command.reason },
        certificateAuthority,
      )
      if (outcome.status !== 200) translateHttp('MarkPrescriptionUnfulfilled', outcome)
    },
  }
}
