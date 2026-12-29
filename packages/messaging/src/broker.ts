// O BROKER DE VERDADE, e o PULL explícito que substitui o `sleep`.
//
// A decisão D4 do plano: RabbitMQ em container, de verdade, participando dos
// testes. "Coreografia sobre um `EventEmitter` em processo não é o padrão
// Broker — é chamada de função." Então aqui não há dublê, e o adaptador em
// processo que a Fase 2 vai ter para teste de unidade de handler ainda não
// existe porque não há handler para testar em unidade.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE `channel.get()` E NÃO `channel.consume()`.
//
// `consume` é PUSH: o broker entrega quando quiser, e um teste que queira
// observar o efeito precisa esperar. Esperar é `sleep`, e `sleep` é o começo
// de uma suíte intermitente — que este repositório não tem e não vai ter.
//
// `get` é PULL: o processo pede uma mensagem e o broker devolve uma ou
// `false`. "Drenar até vazio" vira um laço que termina por EXAUSTÃO, não por
// tempo, e o mesmo código roda no teste, no benchmark e no container.
//
// O CUSTO ESTÁ DECLARADO: `get` é uma ida ao broker por mensagem e não tem
// prefetch, então é mais lento que `consume` sob volume. Para três eventos por
// prescrição isso não aparece; se um dia aparecer, a troca é de implementação
// desta classe e o laço de quem chama não muda. Em produção um consumidor
// permanente usaria `consume`, e o que falta para isso é um supervisor — que
// não é desta fase.
//
// ───────────────────────────────────────────────────────────────────────────
// A FORMA VERIFICADA no spike de 25/12 contra `rabbitmq:4` com
// `amqplib@2.4.5`, e que este arquivo reproduz inteira: exchange `topic`
// durável, fila durável, binding por routing key, CANAL DE CONFIRMAÇÃO com
// `waitForConfirms()` e `ack` manual.
//
// O QUE A CONFIRMAÇÃO SIGNIFICA, porque é fácil ler demais nela: ela diz que o
// BROKER ACEITOU a mensagem — não que alguma fila a recebeu. Publicar numa
// routing key sem binding é confirmado e a mensagem é descartada. É o
// comportamento correto de um publicador que não conhece os seus assinantes, e
// nesta fase dois dos quatro eventos estão exatamente nessa situação. Está
// dito no README, e não é disfarçado com uma fila sem consumidor.
import * as amqp from 'amqplib'
import { EXCHANGE, routingKeyOf, type EventType } from '@hospital/contracts'
import type { EventPublisher, PendingEvent } from './outbox.ts'

export interface BrokerEnvironment {
  readonly [name: string]: string | undefined
}

export class MissingBrokerConfiguration extends Error {
  constructor(variable: string) {
    super(
      `${variable} is not set. The broker endpoint is configured by environment only — there is ` +
        'no default host and no default credential in this repository.',
    )
    this.name = 'MissingBrokerConfiguration'
  }
}

function required(environment: BrokerEnvironment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new MissingBrokerConfiguration(variable)
  }
  return value
}

/**
 * As mesmas variáveis que a imagem oficial do RabbitMQ consome
 * (`RABBITMQ_DEFAULT_USER` / `RABBITMQ_DEFAULT_PASS`), pela mesma razão que o
 * Postgres: um segundo conjunto de nomes para a mesma credencial é como os
 * dois lados passam a discordar.
 */
export function brokerUrlFromEnvironment(environment: BrokerEnvironment): string {
  const user = encodeURIComponent(required(environment, 'RABBITMQ_DEFAULT_USER'))
  const password = encodeURIComponent(required(environment, 'RABBITMQ_DEFAULT_PASS'))
  const host = required(environment, 'RABBITMQ_HOST')
  const port = Number.parseInt(required(environment, 'RABBITMQ_PORT'), 10)
  if (!Number.isInteger(port) || port <= 0) {
    throw new MissingBrokerConfiguration('RABBITMQ_PORT')
  }
  return `amqp://${user}:${password}@${host}:${port}`
}

/**
 * O PREFIXO DE TOPOLOGIA — ele nomeia o EXCHANGE e as FILAS, e existe por uma
 * razão que foi encontrada rodando, não prevista.
 *
 * Duas cópias do sistema convivem na mesma máquina: a que o `docker compose`
 * sobe, e a que a suíte e o `benchmark/patient-history/` sobem para exercitar e
 * medir. A primeira versão disto prefixava só a FILA, e isso resolvia metade
 * do problema — as duas instâncias deixavam de disputar as mesmas mensagens.
 *
 * A outra metade só apareceu no `docker compose up`: o exchange continuava
 * sendo o mesmo, então tudo o que a suíte PUBLICAVA chegava também à fila da
 * instância do compose, que não tinha o que fazer com aquilo. A demonstração
 * seguinte drenava um acúmulo de mensagens estranhas, reservava estoque por
 * prescrições de teste que não existem no Prontuário dela, e deixava uma
 * mensagem envenenada presa na fila.
 *
 * Prefixar o exchange fecha isso: uma topologia prefixada é um sistema
 * inteiro, isolado do outro, e nada atravessa. Vazio por padrão — o compose
 * usa a topologia de verdade; a suíte e o benchmark declaram a sua.
 */
export function topologyPrefixOf(environment: BrokerEnvironment): string {
  const prefix = environment['HOSPITAL_TOPOLOGY_PREFIX'] ?? ''
  if (!/^[A-Za-z0-9_.\-]*$/.test(prefix)) {
    throw new Error(
      `HOSPITAL_TOPOLOGY_PREFIX may only contain letters, digits, dot, dash and underscore, and ` +
        `"${prefix}" does not`,
    )
  }
  return prefix
}

export interface QueueBinding {
  readonly queue: string
  readonly routingKeys: readonly EventType[]
}

export interface DeliveredMessage {
  /** O `eventId` do envelope. É a chave do inbox. */
  readonly messageId: string
  readonly routingKey: string
  readonly body: unknown
  /** Bytes do corpo como ele chegou do broker. */
  readonly byteLength: number
}

export class BrokerSession {
  private constructor(
    private readonly model: amqp.ChannelModel,
    private readonly channel: amqp.ConfirmChannel,
    /** O exchange desta sessão: o do contrato, com o prefixo de topologia. */
    readonly exchange: string,
  ) {}

  /**
   * `prefix` vazio é a topologia de verdade. Ele é um PARÂMETRO e não uma
   * leitura de ambiente lá dentro: quem abre a sessão decide, e isso aparece
   * na raiz de composição de cada serviço em vez de numa variável lida em
   * algum lugar fundo.
   */
  static async open(url: string, prefix = ''): Promise<BrokerSession> {
    const model = await amqp.connect(url)
    const channel = await model.createConfirmChannel()
    return new BrokerSession(model, channel, `${prefix}${EXCHANGE}`)
  }

  /**
   * Exchange `topic` DURÁVEL. Durável aqui quer dizer que a declaração
   * sobrevive ao reinício do broker — sem isso, o primeiro restart apagaria a
   * topologia e os publicadores passariam a publicar para lugar nenhum.
   */
  async declareExchange(): Promise<void> {
    await this.channel.assertExchange(this.exchange, 'topic', { durable: true })
  }

  /**
   * Fila durável com binding por routing key.
   *
   * `durable: true` na fila e `persistent: true` na mensagem são duas coisas
   * diferentes e precisam das duas: a primeira faz a FILA sobreviver ao
   * restart, a segunda faz a MENSAGEM sobreviver. Com só uma delas o restart
   * encontra uma fila vazia e nada reclama.
   */
  async declareQueue(binding: QueueBinding): Promise<void> {
    if (binding.routingKeys.length === 0) {
      throw new Error(
        `queue "${binding.queue}" was declared with no routing key. A queue bound to nothing ` +
          'receives nothing, and a consumer reading it would wait forever without an error.',
      )
    }
    await this.channel.assertQueue(binding.queue, { durable: true })
    for (const routingKey of binding.routingKeys) {
      await this.channel.bindQueue(binding.queue, this.exchange, routingKeyOf(routingKey))
    }
  }

  publisher(): EventPublisher {
    return {
      publish: async (event: PendingEvent): Promise<void> => {
        const envelope = {
          eventId: event.eventId,
          eventType: event.eventType,
          correlationId: event.correlationId,
          occurredAt: event.occurredAt,
          payloadVersion: event.payloadVersion,
          payload: event.payload,
        }
        this.channel.publish(
          this.exchange,
          routingKeyOf(event.eventType),
          Buffer.from(JSON.stringify(envelope), 'utf8'),
          {
            persistent: true,
            contentType: 'application/json',
            messageId: event.eventId,
            correlationId: event.correlationId,
            type: event.eventType,
          },
        )
        // A confirmação é AGUARDADA antes de o relay marcar a linha como
        // publicada. Sem ela, "publicado" significaria "escrito no socket".
        await this.channel.waitForConfirms()
      },
    }
  }

  /** Uma mensagem, ou `null` quando a fila está vazia. Nunca espera. */
  async fetch(queue: string): Promise<amqp.GetMessage | null> {
    const message = await this.channel.get(queue, { noAck: false })
    return message === false ? null : message
  }

  ack(message: amqp.Message): void {
    this.channel.ack(message)
  }

  /**
   * Devolve a mensagem à fila.
   *
   * `requeue: true` é deliberado e tem um custo declarado: uma mensagem que o
   * handler NUNCA consegue processar volta para sempre. O destino honesto para
   * ela é uma dead-letter exchange, que é da Fase 2 — e é por isso que o plano
   * escolheu RabbitMQ. Enquanto a DLQ não existe, perder a mensagem
   * (`requeue: false`) seria pior: o efeito simplesmente não aconteceria e
   * nada reclamaria.
   */
  nack(message: amqp.Message): void {
    this.channel.nack(message, false, true)
  }

  /**
   * Quantas mensagens estão esperando na fila.
   *
   * É contagem, não tempo — a mesma manobra que o plano usa em toda medição:
   * "quando a pergunta for temporal, a unidade é discreta". É também o número
   * que a Fase 4 vai publicar como `eventsBehind`.
   */
  async depth(queue: string): Promise<number> {
    const reply = await this.channel.checkQueue(queue)
    return reply.messageCount
  }

  /**
   * Esvazia a fila e devolve quantas mensagens foram descartadas.
   *
   * É o que uma medição determinística precisa: uma mensagem sobrando de uma
   * execução anterior seria processada pela seguinte, e o relatório mudaria
   * sem nada no código ter mudado. Em produção isto não existe — nem deveria.
   */
  async purge(queue: string): Promise<number> {
    const reply = await this.channel.purgeQueue(queue)
    return reply.messageCount
  }

  async close(): Promise<void> {
    await this.channel.close()
    await this.model.close()
  }
}
