// C3 — A COMPENSAÇÃO DE S3. A dispensação é cancelada.
//
// O efeito é o INVERSO EXATO de S3: as unidades voltam à prateleira e voltam a
// estar prometidas à reserva, que volta a `held`. Quem a solta é C2, logo
// depois. Separar as duas é o que torna a cadeia observável passo a passo — um
// `UPDATE` só devolveria o mesmo estoque e esconderia que houve duas
// compensações.
//
// O LIMITE HONESTO DESTE PASSO está no README e vai para o ADR-002: o sistema
// compensa uma RESERVA. Um medicamento controlado já fisicamente entregue ao
// paciente não volta por evento nenhum. A SAGA registra a intenção de reverter;
// o mundo não reverte.
import { required, type PrescriptionSagaContext, type SagaContextPatch } from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

export const CancelDispensation: SagaStep = {
  name: 'CancelDispensation',
  kind: 'compensation',
  service: 'pharmacy',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    await ports.pharmacy.cancelDispensation({
      sagaId: context.sagaId,
      dispensationId: required(context.dispensationId, 'CancelDispensation', 'the dispensation id'),
    })
    return {}
  },
}
