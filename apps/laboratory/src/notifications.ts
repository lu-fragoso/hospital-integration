// O HUB DE "RESULTADO PRONTO" — quem está ouvindo, e por qual paciente.
//
// Ele NÃO conhece `ws`. O que ele conhece é `NotificationSink`, que tem um
// método. A razão é testabilidade honesta: o comportamento que importa aqui é
// de roteamento — quem recebe o quê — e amarrá-lo a um socket faria o teste
// desse roteamento precisar de um servidor de verdade para asserir uma coisa
// que não é de rede. O socket de verdade é exercitado no seu próprio teste,
// com um cliente de verdade, e é lá que ele pertence.
//
// A ENTREGA É POR PROCESSO, e isso está declarado em
// `packages/contracts/src/laboratory-notifications.ts`: um laudo emitido numa
// réplica não alcança um cliente conectado a outra. O gatilho para pôr o
// broker no meio é a segunda réplica, e a §7.10 põe escala fora de escopo.
import type { ExamResultReady } from '@hospital/contracts'

/** Para onde uma notificação é escrita. Um método, de propósito. */
export interface NotificationSink {
  send(text: string): void
}

export interface Subscription {
  readonly sink: NotificationSink
  readonly patientId: string
}

export class ResultNotificationHub {
  private readonly subscriptions = new Map<NotificationSink, string>()

  /**
   * Um sink, um paciente.
   *
   * Assinar de novo TROCA o paciente em vez de acumular: a alternativa —
   * acumular — faria um cliente que trocou de tela continuar recebendo o
   * paciente anterior, e ninguém notaria porque o sintoma é notificação a
   * mais, não a menos.
   */
  subscribe(sink: NotificationSink, patientId: string): void {
    this.subscriptions.set(sink, patientId)
  }

  forget(sink: NotificationSink): void {
    this.subscriptions.delete(sink)
  }

  get subscriberCount(): number {
    return this.subscriptions.size
  }

  subscribersOf(patientId: string): number {
    let found = 0
    for (const subscribed of this.subscriptions.values()) {
      if (subscribed === patientId) found += 1
    }
    return found
  }

  /**
   * Empurra o fato para quem assinou AQUELE paciente, e devolve quantos
   * receberam.
   *
   * O número devolvido não é enfeite: ele é o que o comando responde a quem
   * emitiu o laudo e o que o teste assere. Sem ele, "notificado" seria uma
   * palavra — a mesma crítica que o ADR-002 faz a "prescritor notificado".
   * Com ele, "notificado" significa "escrito em N sockets", que é tudo o que
   * um servidor pode afirmar: **ninguém aqui sabe se alguém leu**.
   */
  publish(event: ExamResultReady): number {
    const payload = JSON.stringify(event)
    let delivered = 0
    for (const [sink, patientId] of this.subscriptions) {
      if (patientId !== event.patientId) continue
      sink.send(payload)
      delivered += 1
    }
    return delivered
  }
}
