// A PORTA LOCAL DO PRONTUÁRIO — o que os passos chamam quando quem os executa
// é o próprio Prontuário.
//
// É a MESMA interface que o mediador implementa com um cliente HTTP. Os passos
// de `packages/saga/steps/` não sabem qual das duas está do outro lado — é
// isso que faz as duas variantes reusarem os mesmos passos.
//
// `createPrescription` RECUSA AQUI, e a recusa é a decisão: S1 é o passo que
// ABRE a saga, e na coreografia ninguém reage a um evento para abri-la — o
// pedido chega por REST, de fora. Um Prontuário que executasse S1 reagindo a
// alguma coisa estaria reagindo ao próprio evento que ele publica, que é o
// laço que a Fase 1 tinha e que a Fase 2 desfez.
//
// A TRADUÇÃO DE ERRO segue a mesma regra do lado da Farmácia: recusa de REGRA
// vira `StepRefused` e não se tenta de novo; qualquer outra coisa é tratada
// como transporte.
import { StepRefused, StepNotOwnedByThisService, type EhrPort } from '@hospital/saga'
import { PrescriptionRejected } from '@hospital/domain'
import {
  markPrescriptionFulfilled,
  markPrescriptionUnfulfilled,
  type OutcomeDependencies,
} from './fulfilment-commands.ts'
import { PrescriptionNotPending, UnknownPrescription } from './errors.ts'
import type { StepName } from '@hospital/saga'

function asStepFailure(step: StepName, error: unknown): never {
  if (
    error instanceof UnknownPrescription ||
    error instanceof PrescriptionNotPending ||
    error instanceof PrescriptionRejected
  ) {
    throw new StepRefused(step, error.message)
  }
  throw error
}

export function ehrSagaPort(dependencies: OutcomeDependencies): EhrPort {
  return {
    createPrescription: () => {
      throw new StepNotOwnedByThisService(
        'the EHR acting as a choreography participant',
        'EhrPort.createPrescription',
      )
    },
    markPrescriptionFulfilled: async (command) => {
      try {
        await markPrescriptionFulfilled(dependencies, command)
      } catch (error) {
        return asStepFailure('MarkPrescriptionFulfilled', error)
      }
    },
    markPrescriptionUnfulfilled: async (command) => {
      try {
        await markPrescriptionUnfulfilled(dependencies, command)
      } catch (error) {
        return asStepFailure('MarkPrescriptionUnfulfilled', error)
      }
    },
  }
}
