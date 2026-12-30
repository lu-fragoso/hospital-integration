// C1 — A COMPENSAÇÃO DE S1. A prescrição fica `unfulfilled` e o prescritor é
// notificado.
//
// "NOTIFICADO" AQUI SIGNIFICA UMA COISA SÓ, e o README diz isso com estas
// palavras: o evento `prescription.unfulfilled` foi publicado e consumido.
// Nada neste repositório verifica que o prescritor LEU. A compensação é
// semanticamente incompleta nesse ponto, e declará-lo vale mais do que uma
// asserção que fingisse o contrário.
//
// `reason` é diagnóstico. Ele viaja até aqui porque quem lê um prontuário com
// uma receita não atendida precisa saber se foi falta de estoque ou falha de
// infraestrutura — mas nenhum consumidor ramifica sobre o texto dele.
import { required, type PrescriptionSagaContext, type SagaContextPatch } from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

/** O que se escreve quando a saga compensou sem um motivo mais específico. */
export const COMPENSATED_WITHOUT_REASON = 'the saga was compensated'

export const MarkPrescriptionUnfulfilled: SagaStep = {
  name: 'MarkPrescriptionUnfulfilled',
  kind: 'compensation',
  service: 'ehr',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    await ports.ehr.markPrescriptionUnfulfilled({
      sagaId: context.sagaId,
      prescriptionId: required(
        context.prescriptionId,
        'MarkPrescriptionUnfulfilled',
        'the prescription id',
      ),
      reason: context.reason ?? COMPENSATED_WITHOUT_REASON,
    })
    return {}
  },
}
