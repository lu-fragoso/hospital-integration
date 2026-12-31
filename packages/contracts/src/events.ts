// Os eventos do núcleo transacional — e SÓ eles.
//
// Quatro eventos, que são os quatro passos para a frente da saga de prescrição
// no caminho feliz da Fase 1:
//
//   S1 PrescriptionCreated     (ehr)
//   S2 StockReserved           (pharmacy)
//   S3 DispensationConfirmed   (pharmacy)
//   S4 PrescriptionFulfilled   (ehr)
//
// E OS SEIS DA FASE 2, que são o que faz a COREOGRAFIA existir: três recusas
// e três compensações.
//
//   stock.reservation.failed       (pharmacy)  S2 recusou
//   dispensation.failed            (pharmacy)  S3 recusou
//   prescription.fulfilment.failed (ehr)       S4 recusou
//   dispensation.cancelled         (pharmacy)  C3 executou
//   reservation.released           (pharmacy)  C2 executou
//   prescription.unfulfilled       (ehr)       C1 executou — e é por ele que o
//                                              prescritor é notificado
//
// E UM DÉCIMO PRIMEIRO QUE NÃO É EVENTO DE NEGÓCIO: `saga.compensation.failed`.
// Ele é o único que nunca é publicado no exchange de eventos — ele vai para a
// DEAD-LETTER EXCHANGE, e existe porque o caso "a própria compensação falha" é
// o único em que o sistema não se resolve sozinho. A partir dele a resolução é
// INTERVENÇÃO HUMANA, e o README diz isso com estas palavras.
//
// NENHUM DESTES EVENTOS CARREGA A SEQUÊNCIA. Cada um diz o que ACONTECEU, e
// quem reage a ele decide sozinho o que fazer. É essa a diferença entre a
// coreografia e a orquestração deste repositório: na orquestração a ordem está
// em `packages/saga/orchestration/sequence.ts`, e uma regra de
// `dependency-cruiser` proíbe qualquer serviço de importá-la.
//
// A FASE 3 TROUXE O LABORATÓRIO E ESTA LISTA NÃO MUDOU, e a razão está escrita
// por extenso em `laboratory-notifications.ts`: "resultado pronto" não
// atravessa o exchange, porque quem assina é um CLIENTE e não um serviço. Esta
// lista é o conjunto dos fatos que viajam ENTRE SERVIÇOS por AMQP — é sobre
// ela que `benchmark/saga-debuggability/graph.ts` monta o grafo "quem conhece
// quem", exigindo um publicador por tipo e listando os que ninguém assina.
// Declarar aqui um evento cujo único assinante é o próprio publicador poria no
// grafo uma aresta que não existe.
//
// A FASE 4 ACRESCENTOU DOIS FATOS DO LABORATORIO, e a frase acima deixou de
// ser verdade: `exam.requested` e `exam.reported` atravessam o exchange agora,
// e quem os assina é o MODELO DE LEITURA. Eles entram aqui pela mesma regra
// que os mantinha fora — "um evento cujo único assinante é o próprio
// publicador poria no grafo uma aresta que não existe". Passou a haver
// assinante, e ele não é o publicador.
//
// `exam.result.ready` CONTINUA FORA, e a distinção é a que importa: ele é
// empurrado a um CLIENTE por WebSocket, e cliente não é serviço. Os dois fatos
// novos são o mesmo exame visto de outro lugar — o que o Laboratório GRAVOU —,
// e é disso que uma projeção precisa.
//
// O QUE ISSO CUSTOU, e está declarado em `benchmark/saga-debuggability/graph.ts`:
// o grafo "quem conhece quem" é da SAGA, e ele chamava de `eventsWithNoSubscriber`
// os fatos a que nenhuma tabela de reação responde. Com o modelo de leitura
// assinando quatro deles, o nome passou a mentir e foi trocado por
// `eventsNoSagaParticipantReactsTo`.
//
// OS EVENTOS DE MODELO DE LEITURA — no sentido de um contrato PRÓPRIO da
// projeção — continuam ausentes, pela razão de sempre: a projeção consome os
// fatos que os serviços já publicam, e um segundo vocabulário só para ela
// seria contrato sem necessidade.
//
// AS ROUTING KEYS são declaradas aqui junto com o tipo porque são a mesma
// decisão: o binding da fila e o `eventType` do envelope têm de concordar, e
// mantê-los em arquivos diferentes é como eles passam a discordar.
import {
  ContractViolation,
  parseEnvelope,
  requireNonNegativeInteger,
  requireObject,
  requireString,
  type EventEnvelope,
} from './envelope.ts'

export const EVENT_TYPES = [
  'prescription.created',
  'stock.reserved',
  'dispensation.confirmed',
  'prescription.fulfilled',
  'exam.requested',
  'exam.reported',
  'stock.reservation.failed',
  'dispensation.failed',
  'prescription.fulfilment.failed',
  'dispensation.cancelled',
  'reservation.released',
  'prescription.unfulfilled',
  'saga.compensation.failed',
] as const

export type EventType = (typeof EVENT_TYPES)[number]

/**
 * Exchange único, do tipo `topic`, durável — a forma verificada no spike de
 * 25/12 contra `rabbitmq:4-alpine` com `amqplib@2.4.5`.
 */
export const EXCHANGE = 'hospital.events'

/**
 * A routing key É o `eventType`. Parece redundante e não é: o que a função
 * garante é que não exista um segundo mapa, num segundo arquivo, que possa
 * divergir deste. Quando um evento precisar de routing key diferente do tipo
 * (por exemplo com sufixo de tenant), a mudança acontece AQUI e o teste que
 * cruza os dois lados quebra até que os dois concordem.
 */
export function routingKeyOf(eventType: EventType): string {
  return eventType
}

export interface PrescriptionLineContract {
  readonly medicationId: string
  readonly quantity: number
}

function parseLines(raw: unknown, field: string): readonly PrescriptionLineContract[] {
  if (!Array.isArray(raw)) {
    throw new ContractViolation(`${field} must be an array`)
  }
  if (raw.length === 0) {
    throw new ContractViolation(`${field} must not be empty`)
  }
  return raw.map((entry, index) => {
    const line = requireObject(entry, `${field}[${index}]`)
    const quantity = requireNonNegativeInteger(line['quantity'], `${field}[${index}].quantity`)
    if (quantity === 0) {
      throw new ContractViolation(`${field}[${index}].quantity must be greater than zero`)
    }
    return {
      medicationId: requireString(line['medicationId'], `${field}[${index}].medicationId`),
      quantity,
    }
  })
}

export interface PrescriptionCreated {
  readonly prescriptionId: string
  readonly patientId: string
  readonly prescriberCrm: string
  readonly lines: readonly PrescriptionLineContract[]
}

export interface StockReserved {
  readonly reservationId: string
  readonly prescriptionId: string
  readonly lines: readonly PrescriptionLineContract[]
}

export interface DispensationConfirmed {
  readonly dispensationId: string
  readonly reservationId: string
  readonly prescriptionId: string
}

export interface PrescriptionFulfilled {
  readonly prescriptionId: string
  readonly dispensationId: string
}

export function parsePrescriptionCreated(
  raw: unknown,
): EventEnvelope<'prescription.created', PrescriptionCreated> {
  return parseEnvelope(raw, 'prescription.created', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    patientId: requireString(payload['patientId'], 'payload.patientId'),
    prescriberCrm: requireString(payload['prescriberCrm'], 'payload.prescriberCrm'),
    lines: parseLines(payload['lines'], 'payload.lines'),
  }))
}

export function parseStockReserved(raw: unknown): EventEnvelope<'stock.reserved', StockReserved> {
  return parseEnvelope(raw, 'stock.reserved', (payload) => ({
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    lines: parseLines(payload['lines'], 'payload.lines'),
  }))
}

export function parseDispensationConfirmed(
  raw: unknown,
): EventEnvelope<'dispensation.confirmed', DispensationConfirmed> {
  return parseEnvelope(raw, 'dispensation.confirmed', (payload) => ({
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
  }))
}

export function parsePrescriptionFulfilled(
  raw: unknown,
): EventEnvelope<'prescription.fulfilled', PrescriptionFulfilled> {
  return parseEnvelope(raw, 'prescription.fulfilled', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
  }))
}

// ───────────────────────────────────────────────────────────────────────────
// OS SEIS EVENTOS DA FASE 2.
//
// `reason` é TEXTO LIVRE em todos eles e isso é deliberado: ele é diagnóstico
// para quem lê o log de saga, nunca entrada de decisão. Nenhum consumidor
// ramifica sobre o conteúdo dele — quem ramifica sobre texto de erro acopla o
// consumidor à redação de quem falhou, que é a mesma falha de "comparar
// mensagem em vez de código" que `apps/pharmacy/src/errors.ts` já evita.

export interface StockReservationFailed {
  readonly prescriptionId: string
  readonly reason: string
}

export interface DispensationFailed {
  readonly reservationId: string
  readonly prescriptionId: string
  readonly reason: string
}

export interface PrescriptionFulfilmentFailed {
  readonly prescriptionId: string
  readonly dispensationId: string
  readonly reason: string
}

export interface DispensationCancelled {
  readonly dispensationId: string
  readonly reservationId: string
  readonly prescriptionId: string
}

export interface ReservationReleased {
  readonly reservationId: string
  readonly prescriptionId: string
}

export interface PrescriptionUnfulfilled {
  readonly prescriptionId: string
  readonly reason: string
}

export function parseStockReservationFailed(
  raw: unknown,
): EventEnvelope<'stock.reservation.failed', StockReservationFailed> {
  return parseEnvelope(raw, 'stock.reservation.failed', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

export function parseDispensationFailed(
  raw: unknown,
): EventEnvelope<'dispensation.failed', DispensationFailed> {
  return parseEnvelope(raw, 'dispensation.failed', (payload) => ({
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

export function parsePrescriptionFulfilmentFailed(
  raw: unknown,
): EventEnvelope<'prescription.fulfilment.failed', PrescriptionFulfilmentFailed> {
  return parseEnvelope(raw, 'prescription.fulfilment.failed', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

export function parseDispensationCancelled(
  raw: unknown,
): EventEnvelope<'dispensation.cancelled', DispensationCancelled> {
  return parseEnvelope(raw, 'dispensation.cancelled', (payload) => ({
    dispensationId: requireString(payload['dispensationId'], 'payload.dispensationId'),
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
  }))
}

export function parseReservationReleased(
  raw: unknown,
): EventEnvelope<'reservation.released', ReservationReleased> {
  return parseEnvelope(raw, 'reservation.released', (payload) => ({
    reservationId: requireString(payload['reservationId'], 'payload.reservationId'),
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
  }))
}

export function parsePrescriptionUnfulfilled(
  raw: unknown,
): EventEnvelope<'prescription.unfulfilled', PrescriptionUnfulfilled> {
  return parseEnvelope(raw, 'prescription.unfulfilled', (payload) => ({
    prescriptionId: requireString(payload['prescriptionId'], 'payload.prescriptionId'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

/**
 * O registro que o MEDIADOR manda para a dead-letter exchange quando esgota as
 * tentativas de uma compensação.
 *
 * Por que ele existe só na orquestração: na coreografia a compensação É uma
 * mensagem, e o que vai para a DLQ é a própria mensagem, recusada com
 * `requeue: false` e roteada pelo broker. O mediador não tem mensagem — ele
 * chama por gRPC e por HTTP —, então o que ele manda para o mesmo destino é
 * este registro. Os dois caminhos terminam na MESMA fila, que é o que torna
 * "onde eu procuro uma saga presa" uma pergunta com uma resposta só.
 */
export interface SagaCompensationFailed {
  readonly step: string
  /** Quantas tentativas foram feitas. Contagem, nunca tempo. */
  readonly attempts: number
  readonly reason: string
}

export function parseSagaCompensationFailed(
  raw: unknown,
): EventEnvelope<'saga.compensation.failed', SagaCompensationFailed> {
  return parseEnvelope(raw, 'saga.compensation.failed', (payload) => ({
    step: requireString(payload['step'], 'payload.step'),
    attempts: requireNonNegativeInteger(payload['attempts'], 'payload.attempts'),
    reason: requireString(payload['reason'], 'payload.reason'),
  }))
}

// ───────────────────────────────────────────────────────────────────────────
// OS DOIS EVENTOS DO LABORATÓRIO, da Fase 4.
//
// Eles existem porque o MODELO DE LEITURA precisa dos exames, e a projeção
// consome do broker — não do schema `laboratory`, que `readmodel_app` não
// alcança. Sem estes dois fatos, o histórico do paciente respondido por uma
// leitura teria as prescrições e não teria os exames, e o `sameDataGuard` do
// benchmark recusaria publicar.
//
// `correlationId` DELES É O IDENTIFICADOR DO EXAME, e não um `sagaId`. O
// Laboratório não participa de saga nenhuma; o que correlaciona "exame pedido"
// e "laudo emitido" é o exame. Um `correlationId` vazio não é opção — o
// envelope o recusa — e inventar uma saga para preenchê-lo seria pôr no
// artefato uma correlação que não existe.
//
// ELES SÃO ACRESCENTADOS NO FIM DO ARQUIVO DE PROPÓSITO. Os dois patches de
// `benchmark/saga-debuggability/fifth-step/` aplicam-se a este arquivo, e
// qualquer inserção no meio das regiões que eles tocam os faria deixar de
// aplicar — caso em que o gerador do `saga-debuggability` RECUSA publicar.

export interface ExamRequested {
  readonly examId: string
  readonly patientId: string
  readonly panelCode: string
  /** Dia de calendário, `YYYY-MM-DD`. Fato clínico, não carimbo de sistema. */
  readonly requestedOn: string
}

export interface ExamReported {
  readonly examId: string
  readonly patientId: string
  readonly reportId: string
  readonly reportedOn: string
}

export function parseExamRequested(raw: unknown): EventEnvelope<'exam.requested', ExamRequested> {
  return parseEnvelope(raw, 'exam.requested', (payload) => ({
    examId: requireString(payload['examId'], 'payload.examId'),
    patientId: requireString(payload['patientId'], 'payload.patientId'),
    panelCode: requireString(payload['panelCode'], 'payload.panelCode'),
    requestedOn: requireString(payload['requestedOn'], 'payload.requestedOn'),
  }))
}

export function parseExamReported(raw: unknown): EventEnvelope<'exam.reported', ExamReported> {
  return parseEnvelope(raw, 'exam.reported', (payload) => ({
    examId: requireString(payload['examId'], 'payload.examId'),
    patientId: requireString(payload['patientId'], 'payload.patientId'),
    reportId: requireString(payload['reportId'], 'payload.reportId'),
    reportedOn: requireString(payload['reportedOn'], 'payload.reportedOn'),
  }))
}
