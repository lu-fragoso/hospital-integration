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
// O QUE NÃO ESTÁ AQUI, E A AUSÊNCIA É A DECISÃO: os eventos de compensação
// (`ReservationReleased`, `DispensationCancelled`, `PrescriptionUnfulfilled`),
// os eventos de laboratório e os de modelo de leitura. Eles pertencem às Fases
// 2, 3 e 4, e escrevê-los agora seria desenhar o contrato de um consumidor que
// não existe para revisá-lo quando ele existir. O ganho que a §7.7 atribui ao
// monorepo — mudar o contrato e os consumidores no mesmo commit — é exatamente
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
