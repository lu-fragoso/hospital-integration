// O QUE A FARMÁCIA FAZ QUANDO ALGUMA COISA ACONTECE — e nada além disso.
//
// Cinco linhas, e nenhuma delas menciona o passo seguinte. A Farmácia não sabe
// que existe um Prontuário, não sabe que a receita vai ser marcada atendida, e
// não sabe que a saga acaba depois dela. Ela sabe que uma receita criada pede
// reserva, que uma reserva feita pede dispensação, e que três fatos diferentes
// pedem que ela desfaça o que fez.
//
// DUAS REAÇÕES EXECUTAM O MESMO PASSO, e isso é a coreografia funcionando:
// `ReleaseReservation` é acionado tanto por `dispensation.failed` (a
// dispensação nunca aconteceu, basta soltar) quanto por
// `dispensation.cancelled` (a dispensação foi desfeita por C3, e agora solta).
// Quem conhece essa diferença é quem publica o evento, não quem reage a ele.
//
// ESTE ARQUIVO NÃO IMPORTA `ehr-reactions.ts` e nunca deve. Os dois juntos
// descreveriam a sequência inteira, e o arquivo que os importasse saberia
// tudo o que a orquestração sabe. Cada serviço carrega a sua tabela.
import {
  parseDispensationCancelled,
  parseDispensationFailed,
  parsePrescriptionCreated,
  parsePrescriptionFulfilmentFailed,
  parseStockReserved,
} from '@hospital/contracts'
import { emptyContext, type PrescriptionSagaContext } from '../context.ts'
import { CancelDispensation } from '../steps/cancel-dispensation.ts'
import { ConfirmDispensation } from '../steps/confirm-dispensation.ts'
import { ReleaseReservation } from '../steps/release-reservation.ts'
import { ReserveStock } from '../steps/reserve-stock.ts'
import type { Reaction } from './saga-consumer.ts'

export const PHARMACY_REACTIONS: readonly Reaction[] = [
  {
    event: 'prescription.created',
    step: ReserveStock,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parsePrescriptionCreated(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        lines: event.payload.lines,
      }
    },
    onExhausted: {
      kind: 'publish',
      eventType: 'stock.reservation.failed',
      payload: (context, reason) => ({ prescriptionId: context.prescriptionId, reason }),
    },
  },
  {
    event: 'stock.reserved',
    step: ConfirmDispensation,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parseStockReserved(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        reservationId: event.payload.reservationId,
        lines: event.payload.lines,
      }
    },
    onExhausted: {
      kind: 'publish',
      eventType: 'dispensation.failed',
      payload: (context, reason) => ({
        reservationId: context.reservationId,
        prescriptionId: context.prescriptionId,
        reason,
      }),
    },
  },
  {
    event: 'prescription.fulfilment.failed',
    step: CancelDispensation,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parsePrescriptionFulfilmentFailed(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        dispensationId: event.payload.dispensationId,
        reason: event.payload.reason,
      }
    },
    onExhausted: { kind: 'dead-letter' },
  },
  {
    event: 'dispensation.cancelled',
    step: ReleaseReservation,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parseDispensationCancelled(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        reservationId: event.payload.reservationId,
        dispensationId: event.payload.dispensationId,
      }
    },
    onExhausted: { kind: 'dead-letter' },
  },
  {
    event: 'dispensation.failed',
    step: ReleaseReservation,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parseDispensationFailed(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        reservationId: event.payload.reservationId,
        reason: event.payload.reason,
      }
    },
    onExhausted: { kind: 'dead-letter' },
  },
]
