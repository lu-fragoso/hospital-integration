// O CONTRATO DA NOTIFICAÇÃO "RESULTADO PRONTO" — o que viaja pela 4033.
//
// Ele é um contrato de texto sobre WebSocket, e mora aqui pela mesma razão que
// o `.proto` e o SDL: é o que dois lados concordam. O cliente da Fase 5 (o
// `mfe-exams`, em Vue) vai ler estes mesmos tipos.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE ESTE EVENTO **NÃO** ESTÁ EM `EVENT_TYPES`, E A DECISÃO É DELIBERADA.
//
// `EVENT_TYPES` é o conjunto dos fatos que atravessam o EXCHANGE AMQP entre
// SERVIÇOS — é sobre ele que `benchmark/saga-debuggability/graph.ts` monta o
// grafo "quem conhece quem", e a extração exige que todo tipo declarado tenha
// exatamente um publicador e dê a lista dos que ninguém assina.
//
// "Resultado pronto" não é isso. O assinante dele é um CLIENTE, não um
// serviço: a §7.1 escolheu WebSocket exatamente porque o Laboratório empurra
// para quem está olhando a tela. Declará-lo em `EVENT_TYPES` poria no grafo da
// saga uma aresta que não existe e o listaria como "evento que ninguém assina"
// — um número publicado que mentiria sobre o sistema.
//
// O CUSTO DISSO, declarado e não escondido: a entrega é **por processo**. Um
// laudo emitido na réplica A não alcança um cliente conectado à réplica B.
// Fechar essa janela é pôr o broker no meio (o Laboratório publicaria no
// exchange e consumiria da própria fila), e o gatilho para fazê-lo é o dia em
// que houver mais de uma réplica — que a §7.10 põe fora de escopo. Enquanto
// houver um processo, um processo atende.
import { ContractViolation, requireObject, requireString } from './envelope.ts'
import { EXAM_STATUSES, type ExamStatus } from './laboratory-graphql.ts'

/** O que o cliente manda. Um comando só: "me avise sobre este paciente". */
export interface SubscribeToPatient {
  readonly type: 'subscribe'
  readonly patientId: string
}

/** A confirmação. Ela existe para que o teste e o cliente ESPEREM UM EVENTO. */
export interface SubscriptionConfirmed {
  readonly type: 'subscribed'
  readonly patientId: string
}

/** O empurrão. É este o fato que a §7.1 diz que viaja por WebSocket. */
export interface ExamResultReady {
  readonly type: 'exam.result.ready'
  readonly examId: string
  readonly patientId: string
  readonly panelCode: string
  readonly reportId: string
  readonly status: ExamStatus
}

export interface NotificationRefused {
  readonly type: 'error'
  readonly message: string
}

export type LaboratoryServerMessage =
  | SubscriptionConfirmed
  | ExamResultReady
  | NotificationRefused

export const SUBSCRIBE = 'subscribe'
export const SUBSCRIPTION_CONFIRMED = 'subscribed'
export const EXAM_RESULT_READY = 'exam.result.ready'

/**
 * Lê o que o cliente mandou.
 *
 * Ela lança `ContractViolation` em vez de devolver `null` porque o servidor
 * responde a recusa ao cliente com a mensagem: um socket que ignora em
 * silêncio o que não entendeu é um socket em que o cliente fica esperando para
 * sempre.
 */
export function parseSubscribeCommand(raw: unknown): SubscribeToPatient {
  const message = requireObject(raw, 'message')
  const type = requireString(message['type'], 'message.type')
  if (type !== SUBSCRIBE) {
    throw new ContractViolation(
      `message.type must be "${SUBSCRIBE}" and is "${type}". The laboratory socket takes one ` +
        'command; everything else it pushes.',
    )
  }
  return { type: SUBSCRIBE, patientId: requireString(message['patientId'], 'message.patientId') }
}

/** Lê o que o servidor mandou — a metade do contrato que o CLIENTE verifica. */
export function parseServerMessage(raw: unknown): LaboratoryServerMessage {
  const message = requireObject(raw, 'message')
  const type = requireString(message['type'], 'message.type')
  if (type === SUBSCRIPTION_CONFIRMED) {
    return {
      type: SUBSCRIPTION_CONFIRMED,
      patientId: requireString(message['patientId'], 'message.patientId'),
    }
  }
  if (type === EXAM_RESULT_READY) {
    const status = requireString(message['status'], 'message.status')
    if (!(EXAM_STATUSES as readonly string[]).includes(status)) {
      throw new ContractViolation(`message.status must be one of ${EXAM_STATUSES.join(', ')}`)
    }
    return {
      type: EXAM_RESULT_READY,
      examId: requireString(message['examId'], 'message.examId'),
      patientId: requireString(message['patientId'], 'message.patientId'),
      panelCode: requireString(message['panelCode'], 'message.panelCode'),
      reportId: requireString(message['reportId'], 'message.reportId'),
      status: status as ExamStatus,
    }
  }
  if (type === 'error') {
    return { type: 'error', message: requireString(message['message'], 'message.message') }
  }
  throw new ContractViolation(`"${type}" is not a message this socket sends`)
}
