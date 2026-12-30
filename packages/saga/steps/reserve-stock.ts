// S2 — O ESTOQUE É RESERVADO.
//
// A FALHA DE S2 TAMBÉM É DE DOMÍNIO, e ela é a compensação mais importante
// deste repositório: o seed tem `MED-00003` com UMA unidade na prateleira, e o
// cenário pede cinco. A Farmácia recusa porque a regra dela recusa — o
// `UPDATE` guardado não acha linha, e `InsufficientStock` sobe. Nada é
// simulado, nada é injetado.
//
// `required` em `lines` e `prescriptionId` não é defesa: é a asserção de que
// este passo não roda antes de S1. Na coreografia os dois vêm do evento
// `prescription.created`; na orquestração, do remendo que S1 devolveu.
import { required, type PrescriptionSagaContext, type SagaContextPatch } from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

export const ReserveStock: SagaStep = {
  name: 'ReserveStock',
  kind: 'forward',
  service: 'pharmacy',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    const reserved = await ports.pharmacy.reserveStock({
      sagaId: context.sagaId,
      prescriptionId: required(context.prescriptionId, 'ReserveStock', 'the prescription id'),
      items: required(context.lines, 'ReserveStock', 'the prescription lines'),
    })
    return { reservationId: reserved.reservationId }
  },
}
