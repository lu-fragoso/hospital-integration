// S1 — A PRESCRIÇÃO É EMITIDA.
//
// Quem avalia as invariantes clínicas é o agregado portado do `clean-vs-ddd`,
// dentro do Prontuário. Este passo não conhece regra nenhuma: ele entrega o
// pedido pela porta e guarda o que voltou.
//
// A FALHA DE S1 É DE DOMÍNIO, e por isso ela não precisa de injeção: o seed
// tem um paciente alérgico a um medicamento do catálogo, e prescrevê-lo é
// recusado pela regra R1 do agregado. É o caminho mais honesto que existe para
// exercitar "falha em S1 → nenhuma compensação": nada é simulado.
import {
  required,
  stockLinesOf,
  type PrescriptionSagaContext,
  type SagaContextPatch,
} from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

export const CreatePrescription: SagaStep = {
  name: 'CreatePrescription',
  kind: 'forward',
  service: 'ehr',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    const request = required(context.request, 'CreatePrescription', 'the prescription request')
    const created = await ports.ehr.createPrescription({
      sagaId: context.sagaId,
      variant: context.variant,
      request,
    })
    return { prescriptionId: created.prescriptionId, lines: stockLinesOf(request) }
  },
}
