// S3 — A DISPENSAÇÃO É CONFIRMADA: o que estava prometido sai da prateleira.
//
// A FALHA DE S3 PRECISA SER INJETADA, e a razão está no plano: "para S3 e S4 é
// preciso derrubar uma chamada que, no caminho feliz, funciona". Não há dado
// que faça este passo recusar depois de S2 ter funcionado — a reserva já
// garantiu as unidades. Então a falha vem do LIMITE DE TRANSPORTE: o
// interceptor do servidor gRPC na orquestração, o middleware do consumidor na
// coreografia. O código que compensa em seguida é o de produção, intocado.
import { required, type PrescriptionSagaContext, type SagaContextPatch } from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

export const ConfirmDispensation: SagaStep = {
  name: 'ConfirmDispensation',
  kind: 'forward',
  service: 'pharmacy',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    const confirmed = await ports.pharmacy.confirmDispensation({
      sagaId: context.sagaId,
      reservationId: required(context.reservationId, 'ConfirmDispensation', 'the reservation id'),
    })
    return { dispensationId: confirmed.dispensationId }
  },
}
