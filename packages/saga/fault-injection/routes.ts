// COMO O PLANO CHEGA AO PROCESSO QUE VAI FALHAR.
//
// Duas rotas operacionais, sob `/internal/`, montadas por cada serviço que tem
// um limite de transporte injetável. Quem registra é quem monta o cenário — a
// suíte, ou o `yarn demo:saga` —, e o plano é sempre EXPLÍCITO e sempre
// chaveado por `sagaId`.
//
// POR QUE UMA ROTA E NÃO UMA VARIÁVEL DE AMBIENTE COM O PLANO DENTRO. Porque o
// identificador da saga só existe depois que a saga começa, e um plano que
// fosse lido na subida teria de nomear uma saga que ainda não foi criada. A
// variável de ambiente liga o MECANISMO; a rota entrega o PLANO.
//
// POR QUE ELAS EXISTEM MESMO COM A INJEÇÃO DESLIGADA. Porque o controle
// negativo de todo cenário é "o mesmo cenário, o mesmo plano registrado, a
// injeção desligada". Se a rota sumisse junto com a flag, o controle negativo
// passaria a diferir do cenário em DUAS coisas — e um controle que difere em
// duas coisas não isola nenhuma. A resposta diz `enabled`, e é por aí que um
// teste confirma em qual dos dois mundos ele está.
import type { JsonResponse, Route } from '@hospital/messaging'
import { InvalidFaultPlan, parseFaultPlan, type FaultPlan } from './plan.ts'

export function faultInjectionRoutes(plan: FaultPlan): readonly Route[] {
  return [
    {
      method: 'POST',
      path: '/internal/fault-plan',
      handler: async (request) => {
        const entries = parseFaultPlan(request.body)
        plan.register(entries)
        return {
          status: 200,
          body: { enabled: plan.enabled, registered: plan.registered.length },
        }
      },
    },
    {
      method: 'DELETE',
      path: '/internal/fault-plan',
      handler: async (request) => {
        const sagaId = request.query.get('sagaId')
        plan.clear(sagaId ?? undefined)
        return {
          status: 200,
          body: { enabled: plan.enabled, registered: plan.registered.length },
        }
      },
    },
  ]
}

/** Um plano malformado é 400, nunca 500: quem escreveu errado precisa saber o quê. */
export function translateFaultInjectionError(error: unknown): JsonResponse | null {
  if (error instanceof InvalidFaultPlan) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  return null
}
