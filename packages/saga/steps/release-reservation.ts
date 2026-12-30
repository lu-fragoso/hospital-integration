// C2 — A COMPENSAÇÃO DE S2. A reserva é liberada e o estoque volta ao valor
// que tinha antes da saga.
//
// É a compensação que o caso "a própria compensação falha" usa: quando ELA
// esgota as tentativas, o estoque fica preso, a mensagem vai para a
// dead-letter exchange, o log de saga registra `compensation_failed` com o
// nome deste passo, e a saga NÃO é marcada como concluída. A partir daí a
// resolução é intervenção humana — e isso está escrito no README com estas
// palavras, porque uma SAGA que alega se recuperar de tudo é uma SAGA que não
// foi exercitada.
import { required, type PrescriptionSagaContext, type SagaContextPatch } from '../context.ts'
import type { SagaPorts } from '../ports.ts'
import type { SagaStep } from './step.ts'

export const ReleaseReservation: SagaStep = {
  name: 'ReleaseReservation',
  kind: 'compensation',
  service: 'pharmacy',
  async execute(ports: SagaPorts, context: PrescriptionSagaContext): Promise<SagaContextPatch> {
    await ports.pharmacy.releaseReservation({
      sagaId: context.sagaId,
      reservationId: required(context.reservationId, 'ReleaseReservation', 'the reservation id'),
    })
    return {}
  },
}
