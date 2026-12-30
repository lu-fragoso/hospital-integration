// O CONSUMIDOR, drenado por chamada explícita.
//
// `drain()` puxa mensagens até a fila acabar e devolve o que fez. Termina por
// EXAUSTÃO — nunca por tempo —, e é o que permite a um teste escrever
//
//     await consumer.drain()
//     expect(await prescriptionStatus('PRE-00003')).toBe('fulfilled')
//
// sem um único `sleep` no caminho. Um teste que espera tempo é um teste que
// falha sob carga.
//
// O TETO DE MENSAGENS POR DRENAGEM existe por causa do `nack` com requeue: uma
// mensagem que o handler recusa volta para a fila, e sem teto o laço a puxaria
// de novo na mesma drenagem, para sempre. O teto transforma isso num relatório
// de falha em vez de num processo travado.
import { ContractViolation, requireObject, requireString } from '@hospital/contracts'
import type { BrokerSession, DeliveredMessage } from './broker.ts'

/**
 * O QUE O HANDLER DEVOLVE, e por que ele devolve alguma coisa.
 *
 *   `'ack'` (ou nada)  — tratada; sai da fila.
 *   `'dead-letter'`    — tratada ATÉ ONDE DAVA, e o que restou é para humano.
 *                        A mensagem é recusada sem requeue e o BROKER a roteia
 *                        para a dead-letter exchange.
 *   lançar uma exceção — não tratada; volta para a fila e é reentregue.
 *
 * A terceira opção já existia. A segunda chegou com a Fase 2 e tinha de ser um
 * VALOR DE RETORNO, não uma exceção: o handler precisa ter COMMITADO a sua
 * transação — a entrada `compensation_failed` no log de saga — antes de a
 * mensagem ser recusada. Uma exceção não distingue "falhei e quero tentar de
 * novo" de "desisti e já registrei que desisti", e confundir as duas é como
 * uma compensação presa volta para sempre ou some sem rastro.
 */
export type DeliveryDecision = 'ack' | 'dead-letter'

export type DeliveryHandler = (message: DeliveredMessage) => Promise<DeliveryDecision | void>

export interface DrainReport {
  /** Os `eventId` processados e confirmados nesta drenagem, em ordem de chegada. */
  readonly handled: readonly string[]
  /** Os que o handler recusou. Devolvidos à fila; ver o `nack` de `broker.ts`. */
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  /** Os que o handler ENTREGOU À DLQ. Ver `DeliveryDecision`. */
  readonly deadLettered: readonly string[]
}

export interface ConsumerOptions {
  readonly maximumPerDrain?: number
}

export class QueueConsumer {
  private readonly maximumPerDrain: number

  constructor(
    private readonly session: BrokerSession,
    readonly queue: string,
    readonly name: string,
    private readonly handler: DeliveryHandler,
    options: ConsumerOptions = {},
  ) {
    this.maximumPerDrain = options.maximumPerDrain ?? 64
    if (!Number.isInteger(this.maximumPerDrain) || this.maximumPerDrain < 1) {
      throw new Error(`a drain limit of ${this.maximumPerDrain} is not a limit`)
    }
  }

  async drain(): Promise<DrainReport> {
    const handled: string[] = []
    const failed: { messageId: string; reason: string }[] = []
    const deadLettered: string[] = []
    for (let pulled = 0; pulled < this.maximumPerDrain; pulled += 1) {
      const message = await this.session.fetch(this.queue)
      if (message === null) break

      let delivered: DeliveredMessage
      try {
        delivered = readDelivery(message.content, message.fields.routingKey, message.properties.messageId)
      } catch (error) {
        // Mensagem que nem envelope é. Devolvê-la à fila a faria voltar para
        // sempre; aqui ela é recusada E o relatório diz por quê, que é o mais
        // honesto que se consegue sem a DLQ da Fase 2.
        failed.push({ messageId: message.properties.messageId ?? '<none>', reason: String(error) })
        this.session.ack(message)
        continue
      }

      try {
        const decision = await this.handler(delivered)
        if (decision === 'dead-letter') {
          this.session.deadLetter(message)
          deadLettered.push(delivered.messageId)
          continue
        }
        this.session.ack(message)
        handled.push(delivered.messageId)
      } catch (error) {
        this.session.nack(message)
        failed.push({ messageId: delivered.messageId, reason: String(error) })
        // Recusada e devolvida: parar aqui evita puxá-la de novo nesta mesma
        // drenagem, o que faria o relatório contar a mesma falha N vezes.
        break
      }
    }
    return { handled, failed, deadLettered }
  }
}

/**
 * Lê o corpo e CONFERE QUE AS DUAS IDENTIDADES CONCORDAM.
 *
 * A mensagem carrega o id em dois lugares: no `messageId` do AMQP, que o
 * publicador põe, e no `eventId` do envelope, que é o contrato. A chave do
 * inbox é a do ENVELOPE — propriedade de transporte não é contrato. Mas se os
 * dois divergirem, alguma coisa reescreveu um dos lados, e seguir em frente
 * deduplicando pelo id errado é como a mesma mensagem é processada duas vezes.
 * Então isto para aqui.
 */
export function readDelivery(
  content: Buffer,
  routingKey: string,
  transportMessageId: string | undefined,
): DeliveredMessage {
  const body: unknown = JSON.parse(content.toString('utf8'))
  // `requireObject` recusa `null` E array. Um array passa por
  // `typeof === 'object'` e cairia no `requireString` seguinte com uma
  // mensagem sobre o campo em vez de sobre a forma — o erro certo pelo motivo
  // errado.
  const fields = requireObject(body, 'the message body')
  const eventId = requireString(fields['eventId'], 'envelope.eventId')
  if (transportMessageId !== undefined && transportMessageId !== eventId) {
    throw new ContractViolation(
      `the AMQP messageId "${transportMessageId}" and the envelope eventId "${eventId}" disagree. ` +
        'Deduplicating on the wrong one is how the same message is processed twice.',
    )
  }
  return { messageId: eventId, routingKey, body, byteLength: content.byteLength }
}
