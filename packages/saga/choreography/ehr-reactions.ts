// O QUE O PRONTUÁRIO FAZ QUANDO ALGUMA COISA ACONTECE — e nada além disso.
//
// Três linhas, e nenhuma delas menciona o passo seguinte. O Prontuário não
// sabe que `ReserveStock` vem antes de `ConfirmDispensation`, não sabe que a
// Farmácia existe, e não sabe que a saga tem quatro passos. Ele sabe que
// quando uma dispensação é confirmada a receita está atendida, e que quando
// uma reserva é recusada ou liberada a receita não vai ser atendida.
//
// ISSO É A COREOGRAFIA, e é por isso que a comparação da §7.2 tem conteúdo: o
// conhecimento aqui é LOCAL. A regra `only-the-orchestrator-knows-the-sequence`
// do `dependency-cruiser` impede este arquivo de importar
// `packages/saga/orchestration/`, e `apps/ehr` só alcança a sequência pelo
// caminho que a regra fecha.
//
// O QUE A COREOGRAFIA PERDE, e está declarado em vez de escondido: o MOTIVO.
// Quando C1 é acionado por `stock.reservation.failed`, o evento carrega a
// recusa e o prescritor é notificado com ela. Quando é acionado por
// `reservation.released` — a cadeia mais longa, em que a falha aconteceu três
// saltos atrás, na Farmácia —, o motivo original não viajou, e a notificação
// diz apenas que a saga compensou. Na orquestração o mediador carrega o motivo
// inteiro, porque ele estava lá quando a falha aconteceu. Fazer os dois
// coincidirem exigiria pôr `reason` em todo evento de compensação, isto é,
// fazer cada evento carregar o estado da saga — que é a orquestração com outro
// nome. O custo fica onde ele é, e vai para o ADR-002.
import {
  parseDispensationConfirmed,
  parseReservationReleased,
  parseStockReservationFailed,
} from '@hospital/contracts'
import { emptyContext, type PrescriptionSagaContext } from '../context.ts'
import { MarkPrescriptionFulfilled } from '../steps/mark-prescription-fulfilled.ts'
import { MarkPrescriptionUnfulfilled } from '../steps/mark-prescription-unfulfilled.ts'
import type { Reaction } from './saga-consumer.ts'

export const EHR_REACTIONS: readonly Reaction[] = [
  {
    event: 'dispensation.confirmed',
    step: MarkPrescriptionFulfilled,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parseDispensationConfirmed(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        reservationId: event.payload.reservationId,
        dispensationId: event.payload.dispensationId,
      }
    },
    onExhausted: {
      kind: 'publish',
      eventType: 'prescription.fulfilment.failed',
      payload: (context, reason) => ({
        prescriptionId: context.prescriptionId,
        dispensationId: context.dispensationId,
        reason,
      }),
    },
  },
  {
    event: 'stock.reservation.failed',
    step: MarkPrescriptionUnfulfilled,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parseStockReservationFailed(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        reason: event.payload.reason,
      }
    },
    onExhausted: { kind: 'dead-letter' },
  },
  {
    event: 'reservation.released',
    step: MarkPrescriptionUnfulfilled,
    contextOf: (body: unknown): PrescriptionSagaContext => {
      const event = parseReservationReleased(body)
      return {
        ...emptyContext(event.correlationId),
        prescriptionId: event.payload.prescriptionId,
        reservationId: event.payload.reservationId,
      }
    },
    onExhausted: { kind: 'dead-letter' },
  },
]
