// Os eventos do núcleo transacional — e SÓ eles.
//
// Quatro eventos, que são os quatro passos para a frente da saga de prescrição
// no caminho feliz da Fase 1:
//
//   S1 PrescriptionCreated     (ehr)
//   S2 StockReserved           (pharmacy)
//   S3 DispensationConfirmed   (pharmacy)
//   S4 PrescriptionFulfilled   (ehr)
//
// E OS SEIS DA FASE 2, que são o que faz a COREOGRAFIA existir: três recusas
// e três compensações.
//
//   stock.reservation.failed       (pharmacy)  S2 recusou
//   dispensation.failed            (pharmacy)  S3 recusou
//   prescription.fulfilment.failed (ehr)       S4 recusou
//   dispensation.cancelled         (pharmacy)  C3 executou
//   reservation.released           (pharmacy)  C2 executou
//   prescription.unfulfilled       (ehr)       C1 executou — e é por ele que o
//                                              prescritor é notificado
//
// E UM DÉCIMO PRIMEIRO QUE NÃO É EVENTO DE NEGÓCIO: `saga.compensation.failed`.
// Ele é o único que nunca é publicado no exchange de eventos — ele vai para a
// DEAD-LETTER EXCHANGE, e existe porque o caso "a própria compensação falha" é
// o único em que o sistema não se resolve sozinho. A partir dele a resolução é
// INTERVENÇÃO HUMANA, e o README diz isso com estas palavras.
//
// NENHUM DESTES EVENTOS CARREGA A SEQUÊNCIA. Cada um diz o que ACONTECEU, e
// quem reage a ele decide sozinho o que fazer. É essa a diferença entre a
// coreografia e a orquestração deste repositório: na orquestração a ordem está
// em `packages/saga/orchestration/sequence.ts`, e uma regra de
// `dependency-cruiser` proíbe qualquer serviço de importá-la.
//
// A FASE 3 TROUXE O LABORATÓRIO E ESTA LISTA NÃO MUDOU, e a razão está escrita
// por extenso em `laboratory-notifications.ts`: "resultado pronto" não
// atravessa o exchange, porque quem assina é um CLIENTE e não um serviço. Esta
// lista é o conjunto dos fatos que viajam ENTRE SERVIÇOS por AMQP — é sobre
// ela que `benchmark/saga-debuggability/graph.ts` monta o grafo "quem conhece
// quem", exigindo um publicador por tipo e listando os que ninguém assina.
// Declarar aqui um evento cujo único assinante é o próprio publicador poria no
// grafo uma aresta que não existe.
//
// OS EVENTOS DE MODELO DE LEITURA continuam ausentes, pela razão de sempre:
// contrato de consumidor que não existe é especulação, e o ganho que a §7.7
// atribui ao monorepo — mudar o contrato e os consumidores no mesmo commit — é
// o que torna a antecipação desnecessária.
//
// AS ROUTING KEYS são declaradas aqui junto com o tipo porque são a mesma
// decisão: o binding da fila e o `eventType` do envelope têm de concordar, e
// mantê-los em arquivos diferentes é como eles passam a discordar.
import {
  ContractViolation,
  parseEnvelope,
  requireNonNegativeInteger,
  requireObject,
  requireString,
  type EventEnvelope,
} from './envelope.ts'

export const EVENT_TYPES = [
  'prescription.created',
  'stock.reserved',
  'dispensation.confirmed',
  'prescription.fulfilled',
  'stock.reservation.failed',
  'dispensation.failed',
  'prescription.fulfilment.failed',
  'dispensation.cancelled',
  'reservation.released',
  'prescription.unfulfilled',
  'saga.compensation.failed',
] as const

export type EventType = (typeof EVENT_TYPES)[number]

/**
 * Exchange único, do tipo `topic`, durável — a forma verificada no spike de
 * 25/12 contra `rabbitmq:4-alpine` com `amqplib@2.4.5`.
 */
export const EXCHANGE = 'hospital.events'

/**
 * A routing key É o `eventType`. Parece redundante e não é: o que a função
 * garante é que não exista um segundo mapa, num segundo arquivo, que possa
 * divergir deste. Quando um evento precisar de routing key diferente do tipo
 * (por exemplo com sufixo de tenant), a mudança acontece AQUI e o teste que
 * cruza os dois lados quebra até que os dois concordem.
 */
export function routingKeyOf(eventType: EventType): string {
  return eventType
}

export interface PrescriptionLineContract {
  readonly medicationId: string
  readonly quantity: number
}

function parseLines(raw: unknown, field: string): readonly PrescriptionLineContract[] {
  if (!Array.isArray(raw)) {
    throw new ContractViolation(`${field} must be an array`)
  }
  if (raw.length === 0) {
    throw new ContractViolation(`${field} must not be empty`)
  }
  return raw.map((entry, index) => {
    const line = requireObject(entry, `${field}[${index}]`)
    const quantity = requireNonNegativeInteger(line['quantity'], `${field}[${index}].quantity`)
    if (quantity === 0) {
      throw new ContractViolation(`${field}[${index}].quantity must be greater than zero`)
    }
    return {
      medicationId: requireString(line['medicationId'], `${field}[${index}].medicationId`),
      quantity,
    }
  })
}

export interface PrescriptionCreated {
  readonly prescriptionId: string
  readonly patientId: string
  readonly prescriberCrm: string
  readonly lines: readonly PrescriptionLineContract[]
}

export interface StockReserved {
  readonly reservationId: string
  readonly prescriptionId: string
  readonly lines: readonly PrescriptionLineContract[]
}

export interface DispensationConfirmed {
  readonly dispensationId: string
  readonly reservationId: string
  readonly prescriptionId: string
}

export interface PrescriptionFulfilled {
  readonly prescriptionId: string
  readonly dispensationId: string
}

export function parsePrescriptionCreated(
  raw: unknown,
): EventEnvelope<'prescription.created', PrescriptionCreated> {
  return parseEnvelope(raw, 'prescription.created', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    patientId: requireString(payload['patientId'], 'payload.patientId'),
    prescriberCrm: requireString(payload['prescriberCrm'], 'payload.prescriberCrm'),
    lines: parseLines(payload['lines'], 'payload.lines'),
  }))
}

export function parseStockReserved(raw: unknown): EventEnvelope<'stock.reserved', StockReserved> {
  return parseEnvelope(raw, 'stock.reserved', (payload) => ({
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    lines: parseLines(payload['lines'], 'payload.lines'),
  }))
}

export function parseDispensationConfirmed(
  raw: unknown,
): EventEnvelope<'dispensation.confirmed', DispensationConfirmed> {
  return parseEnvelope(raw, 'dispensation.confirmed', (payload) => ({
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
  }))
}

export function parsePrescriptionFulfilled(
  raw: unknown,
): EventEnvelope<'prescription.fulfilled', PrescriptionFulfilled> {
  return parseEnvelope(raw, 'prescription.fulfilled', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
  }))
}

// ───────────────────────────────────────────────────────────────────────────
// OS SEIS EVENTOS DA FASE 2.
//
// `reason` é TEXTO LIVRE em todos eles e isso é deliberado: ele é diagnóstico
// para quem lê o log de saga, nunca entrada de decisão. Nenhum consumidor
// ramifica sobre o conteúdo dele — quem ramifica sobre texto de erro acopla o
// consumidor à redação de quem falhou, que é a mesma falha de "comparar
// mensagem em vez de código" que `apps/pharmacy/src/errors.ts` já evita.

export interface StockReservationFailed {
  readonly prescriptionId: string
  readonly reason: string
}

export interface DispensationFailed {
  readonly reservationId: string
  readonly prescriptionId: string
  readonly reason: string
}

export interface PrescriptionFulfilmentFailed {
  readonly prescriptionId: string
  readonly dispensationId: string
  readonly reason: string
}

export interface DispensationCancelled {
  readonly dispensationId: string
  readonly reservationId: string
  readonly prescriptionId: string
}

export interface ReservationReleased {
  readonly reservationId: string
  readonly prescriptionId: string
}

export interface PrescriptionUnfulfilled {
  readonly prescriptionId: string
  readonly reason: string
}

export function parseStockReservationFailed(
  raw: unknown,
): EventEnvelope<'stock.reservation.failed', StockReservationFailed> {
  return parseEnvelope(raw, 'stock.reservation.failed', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

export function parseDispensationFailed(
  raw: unknown,
): EventEnvelope<'dispensation.failed', DispensationFailed> {
  return parseEnvelope(raw, 'dispensation.failed', (payload) => ({
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

export function parsePrescriptionFulfilmentFailed(
  raw: unknown,
): EventEnvelope<'prescription.fulfilment.failed', PrescriptionFulfilmentFailed> {
  return parseEnvelope(raw, 'prescription.fulfilment.failed', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

export function parseDispensationCancelled(
  raw: unknown,
): EventEnvelope<'dispensation.cancelled', DispensationCancelled> {
  return parseEnvelope(raw, 'dispensation.cancelled', (payload) => ({
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
  }))
}

export function parseReservationReleased(
  raw: unknown,
): EventEnvelope<'reservation.released', ReservationReleased> {
  return parseEnvelope(raw, 'reservation.released', (payload) => ({
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
  }))
}

export function parsePrescriptionUnfulfilled(
  raw: unknown,
): EventEnvelope<'prescription.unfulfilled', PrescriptionUnfulfilled> {
  return parseEnvelope(raw, 'prescription.unfulfilled', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

/**
 * O registro que o MEDIADOR manda para a dead-letter exchange quando esgota as
 * tentativas de uma compensação.
 *
 * Por que ele existe só na orquestração: na coreografia a compensação É uma
 * mensagem, e o que vai para a DLQ é a própria mensagem, recusada com
 * `requeue: false` e roteada pelo broker. O mediador não tem mensagem — ele
 * chama por gRPC e por HTTP —, então o que ele manda para o mesmo destino é
 * este registro. Os dois caminhos terminam na MESMA fila, que é o que torna
 * "onde eu procuro uma saga presa" uma pergunta com uma resposta só.
 */
export interface SagaCompensationFailed {
  readonly step: string
  /** Quantas tentativas foram feitas. Contagem, nunca tempo. */
  readonly attempts: number
  readonly reason: string
}

export function parseSagaCompensationFailed(
  raw: unknown,
): EventEnvelope<'saga.compensation.failed', SagaCompensationFailed> {
  return parseEnvelope(raw, 'saga.compensation.failed', (payload) => ({
    step: requireString(payload['step'], 'payload.step'),
    attempts: requireNonNegativeInteger(payload['attempts'], 'payload.attempts'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}
