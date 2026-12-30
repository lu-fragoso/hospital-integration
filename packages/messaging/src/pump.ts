// O PUMP — "avance o sistema até ele parar de ter o que fazer".
//
// É a única coisa que move mensagem neste repositório, e ela é CHAMADA, nunca
// agendada. Não há `setInterval`, não há `sleep`, não há temporizador em lugar
// nenhum: um teste chama `run()`, o benchmark chama `run()`, e o container
// expõe `POST /internal/messaging/pump` que chama `run()`.
//
// POR QUE UM CAMINHO SÓ, e não um temporizador no container e uma chamada
// explícita no teste. "Superfície divergindo entre dois caminhos" é a quarta
// falha que este projeto já cometeu, e aqui ela teria a forma pior: o que o
// desenvolvedor vê subindo o compose não seria o que o CI exercita. Com um
// caminho só, a saída colada no README é produzida pelo mesmo código que a
// suíte roda.
//
// O QUE ISTO NÃO É: um supervisor de produção. Em produção o pump viria de um
// agendador ou de um `channel.consume` permanente, e o que falta para isso é
// um processo que o chame sozinho — não é desta fase, e o README diz isso em
// vez de deixar parecer que um daemon existe.
//
// O LAÇO TERMINA POR EXAUSTÃO. Uma rodada publica o que estiver pendente e
// drena os consumidores; os handlers podem gravar novas linhas de outbox, e
// por isso há outra rodada. Para quando uma rodada inteira não publica nem
// processa nada. O teto de rodadas existe para que um ciclo — um handler que
// produz o evento que o aciona — vire erro em vez de processo travado.
//
// UMA ENTREGA RECUSADA CONTA COMO TRABALHO, e isso é da Fase 2. Uma mensagem
// que o handler recusa volta para a fila e tem de ser REENTREGUE para que a
// tentativa seguinte aconteça; se a rodada parasse ali, o pump devolveria
// "nada mais a fazer" com uma mensagem esperando na fila e a saga parada no
// meio. Contá-la como trabalho é o que faz a política de tentativas terminar
// por CONTAGEM — o passo, ao esgotar as tentativas pinadas, para de lançar e
// publica a recusa ou entrega à DLQ, e aí a rodada seguinte não tem mais nada.
// Sem isso, a alternativa seria esperar, e esperar é `sleep`.
import type { QueueConsumer } from './consumer.ts'
import type { OutboxRelay } from './outbox.ts'

export interface PumpReport {
  /** `eventId` publicados do outbox para o broker. */
  readonly published: readonly string[]
  /** `eventId` consumidos das filas deste serviço e confirmados. */
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  /** `eventId` entregues à dead-letter exchange nesta corrida. */
  readonly deadLettered: readonly string[]
  /** Quantas rodadas foram precisas. Uma rodada a mais que o necessário é sempre a última. */
  readonly rounds: number
}

export class PumpDidNotSettle extends Error {
  constructor(rounds: number) {
    super(
      `the messaging pump still had work after ${rounds} rounds. A handler that publishes the ` +
        'event that triggers it never settles, and waiting longer would only hide it.',
    )
    this.name = 'PumpDidNotSettle'
  }
}

export class MessagingPump<DB> {
  constructor(
    private readonly relay: OutboxRelay<DB>,
    private readonly consumers: readonly QueueConsumer[],
    // O TETO DE RODADAS. Ele existe para que um CICLO — um handler que
    // publica o evento que o aciona — vire erro em vez de processo travado, e
    // não para limitar trabalho legítimo. Subiu de 16 para 64 na Fase 2: uma
    // saga que falha em S4 e compensa inteira move, numa corrida só, quatro
    // passos para a frente, três tentativas da recusa e três compensações com
    // os eventos entre elas. Dezesseis rodadas eram menos que isso, e o
    // sintoma seria `PumpDidNotSettle` num caminho correto.
    private readonly maximumRounds = 64,
  ) {}

  async run(): Promise<PumpReport> {
    const published: string[] = []
    const handled: string[] = []
    const failed: { messageId: string; reason: string }[] = []
    const deadLettered: string[] = []
    for (let round = 1; round <= this.maximumRounds; round += 1) {
      const publishedNow = await this.relay.drain()
      published.push(...publishedNow)

      let movedNow = 0
      for (const consumer of this.consumers) {
        const report = await consumer.drain()
        handled.push(...report.handled)
        failed.push(...report.failed)
        deadLettered.push(...report.deadLettered)
        movedNow += report.handled.length + report.failed.length + report.deadLettered.length
      }

      if (publishedNow.length === 0 && movedNow === 0) {
        return { published, handled, failed, deadLettered, rounds: round }
      }
    }
    throw new PumpDidNotSettle(this.maximumRounds)
  }
}
