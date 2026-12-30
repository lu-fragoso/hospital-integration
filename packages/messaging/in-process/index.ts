// O BARRAMENTO EM PROCESSO — e a lista fechada do que ele pode testar.
//
// A decisão D4 do plano o autoriza com uma frase e uma proibição coladas:
//
//   "Um adaptador em processo existe APENAS para testes de unidade de handler.
//    NENHUM teste de compensação, de idempotência ou de ordenação pode usá-lo."
//
// A razão é a §7.2: coreografia é o padrão Broker, e coreografia sobre um
// barramento em processo não é o padrão Broker — é chamada de função com nome
// bonito. Em processo todo mundo conhece todo mundo, a entrega é síncrona e
// ordenada, não existe reentrega, não existe recusa e não existe dead-letter.
// Um teste de compensação que passasse por aqui estaria provando que uma
// função chama outra, e publicaria isso como "a saga compensa".
//
// ESTE DIRETÓRIO É O ALVO DE UMA REGRA DE DEPENDÊNCIA. `.dependency-cruiser.js`
// declara `compensation-specs-do-not-use-the-in-process-bus`, que proíbe
// qualquer coisa sob `packages/saga/compensation/` de alcançá-lo — direta ou
// transitivamente, import de tipo incluído. A regra tem fixture negativa, e a
// mutação que a derruba está registrada no relatório da fase. Sem a regra, a
// proibição acima seria um comentário, e comentário não impede ninguém.
//
// E ELE É UM DIRETÓRIO COM ÍNDICE, não um arquivo dentro de `src/`, por uma
// razão que a mutação encontrou: o resolvedor do `dependency-cruiser` não lê
// o campo `exports` do `package.json`. Com o alvo em `src/in-process-broker.ts`,
// o import `@hospital/messaging/in-process` ficava NÃO RESOLVIDO, não entrava
// no grafo, e a regra passava verde sobre a violação. Com o diretório, o
// resolvedor cai no `index.ts` por caminho e a aresta existe.
// `scripts/dependency-rules.spec.ts` tem o guarda que impede a volta disso:
// nenhum especificador `@hospital/*` do repositório pode ficar sem resolver.
//
// O QUE ELE SERVE, então: um handler é uma função de `DeliveredMessage` para
// decisão. Testar essa função — que ela recusa uma routing key que não
// conhece, que ela devolve `dead-letter` em vez de lançar, que ela lê o
// envelope pelo parser do contrato — não precisa de broker nenhum, e abrir uma
// conexão AMQP para isso tornaria lento um teste que é puro.
import { ContractViolation, routingKeyOf, type EventType } from '@hospital/contracts'
import type { DeliveredMessage } from '../src/broker.ts'
import type { DeliveryDecision, DeliveryHandler } from '../src/consumer.ts'
import type { EventPublisher, PendingEvent } from '../src/outbox.ts'

export interface InProcessDelivery {
  readonly messageId: string
  readonly routingKey: string
  readonly decision: DeliveryDecision
}

/**
 * Um publicador e um entregador, na memória do processo.
 *
 * NÃO é uma `BrokerSession`, de propósito, e não implementa a interface dela:
 * se ele fosse substituível por uma sessão de verdade, alguém o substituiria
 * num teste de integração e a troca passaria despercebida. Ele publica para
 * uma lista e entrega quando mandado — nada mais.
 */
export class InProcessBus implements EventPublisher {
  private readonly pending: PendingEvent[] = []

  async publish(event: PendingEvent): Promise<void> {
    this.pending.push(event)
    return Promise.resolve()
  }

  /** O que foi publicado e ainda não entregue, em ordem de publicação. */
  get queued(): readonly PendingEvent[] {
    return this.pending
  }

  /**
   * Entrega o que está na fila a um handler, em ordem de publicação, e devolve
   * o que ele decidiu para cada mensagem.
   *
   * Uma exceção do handler SOBE. Em produção ela viraria `nack` com requeue, e
   * um teste de unidade que a engolisse estaria escondendo o caso que mais
   * importa.
   */
  async deliverTo(handler: DeliveryHandler): Promise<readonly InProcessDelivery[]> {
    const delivered: InProcessDelivery[] = []
    while (this.pending.length > 0) {
      const event = this.pending.shift()
      if (event === undefined) break
      const decision = await handler(messageOf(event))
      delivered.push({
        messageId: event.eventId,
        routingKey: routingKeyOf(event.eventType),
        decision: decision ?? 'ack',
      })
    }
    return delivered
  }
}

/** O envelope como o consumidor de verdade o veria, montado a partir do registro. */
export function messageOf(event: PendingEvent): DeliveredMessage {
  const envelope = {
    eventId: event.eventId,
    eventType: event.eventType,
    correlationId: event.correlationId,
    occurredAt: event.occurredAt,
    payloadVersion: event.payloadVersion,
    payload: event.payload,
  }
  const body = Buffer.from(JSON.stringify(envelope), 'utf8')
  return {
    messageId: event.eventId,
    routingKey: routingKeyOf(event.eventType),
    body: JSON.parse(body.toString('utf8')) as unknown,
    byteLength: body.byteLength,
  }
}

/**
 * Monta uma entrega a partir dos campos, para o teste que quer uma mensagem
 * que NUNCA passou por um outbox — uma routing key que a fila não deveria ter
 * recebido, por exemplo.
 */
export function deliveryOf(
  eventType: EventType,
  correlationId: string,
  payload: Readonly<Record<string, unknown>>,
  eventId = 'EVT-TEST-00001',
): DeliveredMessage {
  if (correlationId.trim().length === 0) {
    throw new ContractViolation('a delivery with no correlation id correlates nothing')
  }
  return messageOf({
    eventId,
    eventType,
    correlationId,
    occurredAt: '2026-03-01T09:00:00.000Z',
    payloadVersion: 1,
    payload,
    sequence: '1',
  })
}
