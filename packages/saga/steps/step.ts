// O QUE É UM PASSO, e por que ele é uma unidade e não um método.
//
// Um passo tem nome, dono, natureza (para a frente ou compensação) e uma
// execução que recebe PORTAS e o estado da saga, e devolve o que mudou. Ele
// não sabe quem o chamou, não sabe o que vem depois e não sabe se há um
// "depois". É isso que permite ao mediador e ao serviço coreografado
// executarem O MESMO objeto.
//
// O QUE ELE DEVOLVE É UM REMENDO, não um estado novo. Na orquestração o
// mediador acumula os remendos; na coreografia o remendo é descartado, porque
// o que carrega o estado adiante é o EVENTO que o efeito publicou. As duas
// leituras são legítimas sobre a mesma assinatura — e é por isso que ela é
// esta.
import type { PrescriptionSagaContext, SagaContextPatch, StepName } from '../context.ts'
import type { SagaPorts, StepService } from '../ports.ts'

export type StepKind = 'forward' | 'compensation'

export interface SagaStep {
  readonly name: StepName
  /**
   * `forward` ou `compensation`, DECLARADO. Não derivado do nome: derivar
   * faria "Cancel…" e "Release…" virarem convenção de escrita, e a primeira
   * compensação com outro verbo seria registrada no log como passo para a
   * frente sem nada ficar vermelho.
   */
  readonly kind: StepKind
  /** Quem executa. É o que `servicesToInspect` conta, e vem daqui, não de prosa. */
  readonly service: StepService
  execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch>
}

/** Aplica o remendo ao contexto. Um lugar só, para que ninguém invente outro. */
export function withPatch(
  context: PrescriptionSagaContext,
  patch: SagaContextPatch,
): PrescriptionSagaContext {
  return { ...context, ...patch }
}
