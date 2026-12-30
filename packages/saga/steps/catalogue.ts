// O CATÁLOGO DOS SETE PASSOS — nome → unidade, e NADA MAIS.
//
// Ele existe porque duas coisas precisam perguntar "quem executa este passo?"
// sem conhecer a sequência: a matriz da §7.2, que deriva de cada cenário qual
// fragmento do log deve conter qual passo, e
// `benchmark/saga-debuggability/`, que conta as arestas de "quem conhece
// quem" a partir do dono declarado de cada passo em vez de a partir de prosa.
//
// O QUE ELE NÃO É, e a distinção é a fase inteira: ele NÃO é a sequência. Não
// há ordem aqui — é um mapa, e um mapa não diz o que vem depois de quê — e não
// há mapa de compensação. Quem sabe que `ConfirmDispensation` vem depois de
// `ReserveStock`, e que `CancelDispensation` desfaz o primeiro, é
// `packages/saga/orchestration/sequence.ts`, e a regra
// `only-the-orchestrator-knows-the-sequence` continua valendo sobre ele.
//
// Os NOMES já eram públicos antes deste arquivo: `STEP_NAMES`, em
// `context.ts`, é a lista dos sete e está no índice do pacote desde a primeira
// hora. O que este arquivo acrescenta é a ligação do nome ao OBJETO, de modo
// que `step.service` e `step.kind` — que são declarados pelo passo — possam
// ser lidos por quem só tem o nome na mão, por exemplo depois de ler uma linha
// do log de saga.
import { STEP_NAMES, type StepName } from '../context.ts'
import { CancelDispensation } from './cancel-dispensation.ts'
import { ConfirmDispensation } from './confirm-dispensation.ts'
import { CreatePrescription } from './create-prescription.ts'
import { MarkPrescriptionFulfilled } from './mark-prescription-fulfilled.ts'
import { MarkPrescriptionUnfulfilled } from './mark-prescription-unfulfilled.ts'
import { ReleaseReservation } from './release-reservation.ts'
import { ReserveStock } from './reserve-stock.ts'
import type { StepService } from '../ports.ts'
import type { SagaStep } from './step.ts'

const CATALOGUE: ReadonlyMap<StepName, SagaStep> = new Map<StepName, SagaStep>([
  ['CreatePrescription', CreatePrescription],
  ['ReserveStock', ReserveStock],
  ['ConfirmDispensation', ConfirmDispensation],
  ['MarkPrescriptionFulfilled', MarkPrescriptionFulfilled],
  ['CancelDispensation', CancelDispensation],
  ['ReleaseReservation', ReleaseReservation],
  ['MarkPrescriptionUnfulfilled', MarkPrescriptionUnfulfilled],
])

/**
 * A unidade de um nome.
 *
 * Lança em vez de devolver `undefined`: quem pergunta tem um nome que veio de
 * `STEP_NAMES` ou do log de saga, e nos dois casos um nome sem unidade é um
 * defeito — o catálogo ficou para trás de um passo novo. Devolver `undefined`
 * faria esse defeito virar uma contagem silenciosamente menor numa medição.
 */
export function stepNamed(name: StepName): SagaStep {
  const step = CATALOGUE.get(name)
  if (step === undefined) {
    throw new Error(
      `the catalogue has no unit for "${name}". Every one of the seven named steps must have ` +
        'one, or a measurement that counts by owner would silently count less.',
    )
  }
  return step
}

/** Quem executa um passo. Lido do passo, nunca de uma tabela paralela. */
export function serviceOf(name: StepName): StepService {
  return stepNamed(name).service
}

/** Os sete, na ordem em que `STEP_NAMES` os declara. Leitura, nunca sequência. */
export function catalogueOfSteps(): readonly SagaStep[] {
  return STEP_NAMES.map((name) => stepNamed(name))
}
