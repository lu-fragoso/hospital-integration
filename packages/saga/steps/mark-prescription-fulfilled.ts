// S4 — A PRESCRIÇÃO É MARCADA ATENDIDA. O último passo para a frente.
//
// Ele não tem compensação: não há nada depois dele que possa falhar. Quando a
// saga chega aqui e ESTE passo falha, compensam-se os três anteriores, que é a
// linha mais longa da matriz da §7.2 (C3, C2, C1).
import { required, type PrescriptionSagaContext, type SagaContextPatch } from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

export const MarkPrescriptionFulfilled: SagaStep = {
  name: 'MarkPrescriptionFulfilled',
  kind: 'forward',
  service: 'ehr',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    await ports.ehr.markPrescriptionFulfilled({
      sagaId: context.sagaId,
      prescriptionId: required(
        context.prescriptionId,
        'MarkPrescriptionFulfilled',
        'the prescription id',
      ),
      dispensationId: required(
        context.dispensationId,
        'MarkPrescriptionFulfilled',
        'the dispensation id',
      ),
    })
    return {}
  },
}
