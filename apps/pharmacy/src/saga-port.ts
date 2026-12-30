// A PORTA LOCAL DA FARMÁCIA — o que os passos chamam quando quem os executa é
// a própria Farmácia.
//
// É a MESMA interface que o mediador implementa com um cliente gRPC. Os sete
// passos de `packages/saga/steps/` não sabem qual das duas está do outro lado,
// e é isso que faz as duas variantes reusarem os mesmos passos em vez de terem
// duas cópias deles.
//
// A TRADUÇÃO DE ERRO É A PARTE QUE IMPORTA. Uma recusa de REGRA — estoque
// insuficiente, reserva já consumida — vira `StepRefused`, e a saga não a
// tenta de novo: o estado do mundo não mudou entre uma tentativa e a seguinte.
// Qualquer outra coisa é tratada como transporte e é tentada de novo. Do lado
// remoto, quem faz essa mesma distinção é o código de status do gRPC; aqui é o
// tipo do erro. As duas chegam à mesma conclusão porque as duas foram escritas
// a partir da mesma lista — ver `errors.ts`.
import { StepRefused, type PharmacyPort } from '@hospital/saga'
import { cancelDispensation, releaseReservation } from './compensations.ts'
import {
  DispensationAlreadyCancelled,
  InsufficientStock,
  ReservationAlreadyConsumed,
  ReservationNotHeld,
  UnknownDispensation,
  UnknownMedication,
  UnknownReservation,
} from './errors.ts'
import { confirmDispensation, reserveStock, type FulfilmentDependencies } from './fulfilment.ts'
import type { StepName } from '@hospital/saga'

/**
 * As recusas de regra desta Farmácia, por extenso.
 *
 * Lista literal e não `instanceof Error`: um erro de infraestrutura que caísse
 * aqui por engano viraria uma saga compensada onde cabia uma nova tentativa.
 */
function asStepFailure(step: StepName, error: unknown): never {
  if (
    error instanceof InsufficientStock ||
    error instanceof UnknownMedication ||
    error instanceof UnknownReservation ||
    error instanceof ReservationAlreadyConsumed ||
    error instanceof ReservationNotHeld ||
    error instanceof UnknownDispensation ||
    error instanceof DispensationAlreadyCancelled
  ) {
    throw new StepRefused(step, error.message)
  }
  throw error
}

export function pharmacySagaPort(dependencies: FulfilmentDependencies): PharmacyPort {
  return {
    reserveStock: async (command) => {
      try {
        const outcome = await reserveStock(dependencies, {
          sagaId: command.sagaId,
          prescriptionId: command.prescriptionId,
          items: command.items.map((item) => ({
            medicationId: item.medicationId,
            quantity: item.quantity,
          })),
        })
        return { reservationId: outcome.reservationId }
      } catch (error) {
        return asStepFailure('ReserveStock', error)
      }
    },
    confirmDispensation: async (command) => {
      try {
        const outcome = await confirmDispensation(dependencies, command)
        return { dispensationId: outcome.dispensationId }
      } catch (error) {
        return asStepFailure('ConfirmDispensation', error)
      }
    },
    releaseReservation: async (command) => {
      try {
        await releaseReservation(dependencies, command)
      } catch (error) {
        return asStepFailure('ReleaseReservation', error)
      }
    },
    cancelDispensation: async (command) => {
      try {
        await cancelDispensation(dependencies, command)
      } catch (error) {
        return asStepFailure('CancelDispensation', error)
      }
    },
  }
}
