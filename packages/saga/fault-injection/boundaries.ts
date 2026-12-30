// OS TRÊS LIMITES DE TRANSPORTE — e eles são código de produção.
//
// O plano é explícito sobre o que NÃO vale: "injetada num ponto de produção,
// nunca por dublê". Então aqui não há implementação alternativa de serviço, não
// há cliente falso e não há `vi.mock`. O que existe são três envoltórios que a
// RAIZ DE COMPOSIÇÃO de cada processo instala, e que ficam no caminho que a
// requisição de verdade percorre:
//
//   1. `faultInjectingServerInterceptor` — um `ServerInterceptor` do
//      `@grpc/grpc-js`, montado no `new Server({ interceptors })` da Farmácia.
//      Ele vê a mensagem já desserializada, antes de qualquer handler, e
//      responde `UNAVAILABLE` sem que a chamada chegue ao serviço. É o limite
//      literal: o que falha é a CHAMADA, não o comando.
//   2. `faultInjectingBeforeHandler` — o gancho `beforeHandler` do servidor
//      JSON, montado na raiz de composição do Prontuário. Mesmo lugar, outro
//      transporte: os comandos que o mediador manda ao Prontuário atravessam
//      REST.
//   3. `faultInjectingStepInvocation` — o middleware do consumidor AMQP. Na
//      coreografia não há chamada de rede para derrubar: a mensagem já chegou,
//      e o que o limite controla é se ela VIRA EFEITO. Este envoltório é a
//      única coisa entre a entrega e o passo, e a política de tentativas que
//      está por fora dele é a do consumidor — que é como uma mensagem rejeitada
//      volta para a fila e é reentregue.
//
// COMO SE PROVA QUE ISTO NÃO É UM DUBLÊ. Tirar qualquer um dos três da raiz de
// composição muda o comportamento de produção, e o cenário de compensação
// correspondente passa a terminar no caminho feliz. É a mutação registrada no
// relatório da fase: a suíte fica vermelha dizendo que a saga foi concluída
// `fulfilled` onde se esperava `compensated`.
//
// COM A INJEÇÃO DESLIGADA os três são instalados do mesmo jeito e não fazem
// nada, porque `FaultPlan.shouldFail` responde `null`. O controle negativo de
// todo cenário é exatamente isso: mesmo código, mesmo plano registrado, uma
// variável de ambiente a menos.
import * as grpc from '@grpc/grpc-js'
import type { BeforeHandler, JsonRequest, Route } from '@hospital/messaging'
import { isStepName, type StepName } from '../context.ts'
import type { StepInvocation } from '../choreography/saga-consumer.ts'
import { InjectedTransportFault, type FaultPlan } from './plan.ts'

/**
 * O nome do passo a partir do caminho do método gRPC.
 *
 * `/hospital.pharmacy.v1.PharmacyCommandService/ReserveStock` → `ReserveStock`.
 * Não há mapa: os RPCs da Farmácia TÊM o nome dos passos, e
 * `pharmacy-proto.spec.ts` assere isso contra o `.proto`. Um mapa seria um
 * segundo lugar que pode discordar, e a discordância aqui é silenciosa — a
 * injeção simplesmente deixaria de acontecer.
 */
export function stepOfGrpcPath(path: string): StepName | null {
  const method = path.slice(path.lastIndexOf('/') + 1)
  return isStepName(method) ? method : null
}

function sagaIdOf(message: unknown): string | null {
  if (message === null || typeof message !== 'object') return null
  const sagaId = (message as Record<string, unknown>)['saga_id']
  return typeof sagaId === 'string' && sagaId.length > 0 ? sagaId : null
}

export function faultInjectingServerInterceptor(plan: FaultPlan): grpc.ServerInterceptor {
  return (methodDescriptor, call): grpc.ServerInterceptingCall => {
    const step = stepOfGrpcPath(methodDescriptor.path)
    let rejected = false
    const responder: grpc.Responder = {
      start(next: (listener?: grpc.ServerListener) => void): void {
        next({
          onReceiveMessage(message: unknown, nextMessage: (message: unknown) => void): void {
            const sagaId = sagaIdOf(message)
            const planned = step === null || sagaId === null ? null : plan.shouldFail(sagaId, step)
            if (planned === null) {
              nextMessage(message)
              return
            }
            rejected = true
            // `UNAVAILABLE` e não `INTERNAL`: o chamador precisa distinguir
            // "o serviço recusou" de "a chamada não chegou", e é a segunda
            // que se tenta de novo.
            intercepting.sendStatus({
              code: grpc.status.UNAVAILABLE,
              details: new InjectedTransportFault(
                step as StepName,
                sagaId as string,
                planned.attempt,
                'gRPC',
              ).message,
            })
          },
          onReceiveHalfClose(nextHalfClose: () => void): void {
            // A chamada já terminou com status; seguir adiante entregaria ao
            // handler uma chamada que o cliente já considera encerrada.
            if (rejected) return
            nextHalfClose()
          },
        })
      },
    }
    const intercepting = new grpc.ServerInterceptingCall(call, responder)
    return intercepting
  }
}

/** Como o Prontuário diz qual passo uma rota executa. Declarado ao lado das rotas. */
export type StepOfRoute = (route: Route) => StepName | null

function sagaIdOfBody(body: unknown): string | null {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const sagaId = (body as Record<string, unknown>)['sagaId']
  return typeof sagaId === 'string' && sagaId.length > 0 ? sagaId : null
}

export function faultInjectingBeforeHandler(
  plan: FaultPlan,
  stepOfRoute: StepOfRoute,
): BeforeHandler {
  return (request: JsonRequest, route: Route): void => {
    const step = stepOfRoute(route)
    if (step === null) return
    const sagaId = sagaIdOfBody(request.body)
    if (sagaId === null) return
    const planned = plan.shouldFail(sagaId, step)
    if (planned === null) return
    throw new InjectedTransportFault(step, sagaId, planned.attempt, 'HTTP')
  }
}

/**
 * O middleware do consumidor AMQP.
 *
 * Ele envolve a invocação do passo e é instalado pela raiz de composição do
 * serviço; a política de tentativas do consumidor fica POR FORA dele, de modo
 * que uma invocação derrubada vira mensagem recusada, reentrega, e
 * eventualmente desistência contada.
 */
export function faultInjectingStepInvocation(
  plan: FaultPlan,
  inner: StepInvocation,
): StepInvocation {
  return async (step, context) => {
    const planned = plan.shouldFail(context.sagaId, step.name)
    if (planned !== null) {
      throw new InjectedTransportFault(step.name, context.sagaId, planned.attempt, 'AMQP')
    }
    return inner(step, context)
  }
}
