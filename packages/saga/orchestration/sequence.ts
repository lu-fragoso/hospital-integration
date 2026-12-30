// A SEQUÊNCIA — e este arquivo é o segredo da orquestração.
//
// Ele é a ÚNICA coisa no repositório inteiro que sabe a ordem dos quatro
// passos e qual compensação desfaz qual. Nenhum serviço pode importá-lo, e
// isso não é combinado: `.dependency-cruiser.js` declara
// `only-the-orchestrator-knows-the-sequence`, que proíbe tudo sob `apps/` —
// menos `apps/orchestrator/` — e tudo sob `packages/saga/choreography/` de
// alcançar `packages/saga/orchestration/`, direta ou transitivamente, import
// de tipo incluído. A regra tem fixture negativa, e a mutação que a derruba
// está registrada no relatório da fase.
//
// POR QUE ESSA REGRA É A PEÇA CENTRAL DA FASE. A §7.2 pede duas variantes para
// comparar "quem precisa conhecer quem". Se um serviço coreografado pudesse
// ler esta lista, ele saberia a sequência inteira — e as duas variantes
// passariam a ser a mesma coisa com dois nomes. O teste que prova a
// ignorância não pode ser uma varredura de texto: um `grep` que procurasse o
// arquivo errado passaria verde para sempre. Por isso ele é uma regra sobre o
// GRAFO DE IMPORTS de verdade, construído pelo compilador.
//
// O QUE A LISTA NÃO É: uma máquina de estados. Não há transição condicional,
// não há ramificação, não há salto. A saga de prescrição é uma linha reta de
// quatro passos com três desfazedores, e modelá-la com mais do que isto seria
// construir generalidade para um caso que não existe.
import type { StepName } from '../context.ts'
import type { SagaStep } from '../steps/step.ts'
import { CancelDispensation } from '../steps/cancel-dispensation.ts'
import { ConfirmDispensation } from '../steps/confirm-dispensation.ts'
import { CreatePrescription } from '../steps/create-prescription.ts'
import { MarkPrescriptionFulfilled } from '../steps/mark-prescription-fulfilled.ts'
import { MarkPrescriptionUnfulfilled } from '../steps/mark-prescription-unfulfilled.ts'
import { ReleaseReservation } from '../steps/release-reservation.ts'
import { ReserveStock } from '../steps/reserve-stock.ts'

/**
 * OS QUATRO PASSOS, NA ORDEM.
 *
 * Os objetos são os MESMOS que `packages/saga/choreography/` importa um a um.
 * Não há cópia: o que a orquestração acrescenta é esta ordem, e só ela.
 */
export const FORWARD_STEPS: readonly SagaStep[] = [
  CreatePrescription,
  ReserveStock,
  ConfirmDispensation,
  MarkPrescriptionFulfilled,
]

/**
 * QUAL COMPENSAÇÃO DESFAZ QUAL PASSO.
 *
 * `MarkPrescriptionFulfilled` não aparece: ele é o último, e não há nada
 * depois dele que possa falhar. A ausência dele aqui é o que produz a linha
 * mais longa da matriz da §7.2 — falhar em S4 compensa S3, S2 e S1, nessa
 * ordem.
 */
const COMPENSATIONS: ReadonlyMap<StepName, SagaStep> = new Map<StepName, SagaStep>([
  ['CreatePrescription', MarkPrescriptionUnfulfilled],
  ['ReserveStock', ReleaseReservation],
  ['ConfirmDispensation', CancelDispensation],
])

export function compensationFor(step: StepName): SagaStep | null {
  return COMPENSATIONS.get(step) ?? null
}

/**
 * As compensações a executar quando a saga falha, dados os passos que já
 * terminaram — EM ORDEM INVERSA.
 *
 * Inversa porque desfazer é o contrário de fazer: a dispensação é cancelada
 * antes de a reserva ser liberada, porque cancelar devolve as unidades À
 * RESERVA e é liberar que as devolve à prateleira. Fazer na mesma ordem
 * deixaria `ReleaseReservation` soltando unidades que `CancelDispensation`
 * ainda não tinha devolvido — e o banco recusaria, com a restrição
 * `reserved <= quantity`.
 */
export function compensationPlanFor(completed: readonly StepName[]): readonly SagaStep[] {
  const plan: SagaStep[] = []
  for (const step of [...completed].reverse()) {
    const compensation = compensationFor(step)
    if (compensation !== null) plan.push(compensation)
  }
  return plan
}
