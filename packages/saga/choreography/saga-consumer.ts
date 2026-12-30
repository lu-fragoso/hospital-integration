// O CONSUMIDOR COREOGRAFADO — a política, sem a sequência.
//
// Ele sabe quatro coisas, e nenhuma delas é a ordem dos passos:
//
//   1. qual passo reage a qual evento NESTE serviço (a tabela de reações, que
//      cada serviço traz a sua e que não menciona o passo seguinte);
//   2. quantas tentativas antes de desistir;
//   3. que uma recusa de domínio não se tenta de novo;
//   4. o que fazer ao desistir — publicar a recusa, se o passo era para a
//      frente; mandar para a dead-letter exchange, se era compensação.
//
// NENHUM COMPONENTE CONHECE A SEQUÊNCIA INTEIRA, e é isto que a torna uma
// coreografia de verdade. A prova não é este comentário: é a regra
// `only-the-orchestrator-knows-the-sequence` do `dependency-cruiser`, que
// proíbe este diretório de alcançar `packages/saga/orchestration/`.
//
// ───────────────────────────────────────────────────────────────────────────
// O LIMITE DE TRANSPORTE ESTÁ AQUI DENTRO, e é `invoke`.
//
// Entre a mensagem chegar e o efeito acontecer há exatamente uma função, e ela
// é injetada pela raiz de composição do serviço. Em produção ela chama o
// passo; com `HOSPITAL_FAULT_INJECTION` ligado, a raiz a envolve com
// `faultInjectingStepInvocation`, que consulta o plano e derruba a chamada
// como a rede a derrubaria. Tirar esse envoltório da raiz de composição muda o
// comportamento de produção — é isso que distingue um injetor no limite de
// transporte de um dublê trocado no teste.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE UMA SAGA ORQUESTRADA É IGNORADA AQUI.
//
// Os serviços publicam os mesmos fatos nas duas variantes: a Farmácia grava
// `stock.reserved` no outbox tendo sido chamada pelo mediador ou tendo reagido
// a um evento. O que muda é quem DECIDE o que vem depois. Então o consumidor
// filtra pela variante lida do identificador: numa saga orquestrada ele
// confirma a mensagem e não faz nada, porque o mediador já está conduzindo.
// Sem o filtro, as duas variantes conduziriam a mesma saga ao mesmo tempo.
import type { Kysely } from 'kysely'
import {
  appendToOutbox,
  isoUtc,
  type Clock,
  type DeliveredMessage,
  type DeliveryDecision,
  type DeliveryHandler,
  type IdFactory,
} from '@hospital/messaging'
import type { EventType } from '@hospital/contracts'
import {
  isChoreographed,
  MAXIMUM_ATTEMPTS,
  type PrescriptionSagaContext,
  type SagaContextPatch,
} from '../context.ts'
import { isRetryable } from '../failure.ts'
import { countStepFailures, recordSagaStep } from '../log/saga-log.ts'
import type { SagaStep } from '../steps/step.ts'

export const CHOREOGRAPHY_PAYLOAD_VERSION = 1

/**
 * O que acontece quando um passo esgota as tentativas.
 *
 * `publish` para um passo para a frente: a recusa vira um FATO, e quem reage a
 * ela decide o que fazer. `dead-letter` para uma compensação: não há a quem
 * contar, porque a compensação ERA o plano de recuperação. Ver "Quando a
 * própria compensação falha", no plano.
 */
export type Exhaustion =
  | {
      readonly kind: 'publish'
      readonly eventType: EventType
      payload(
        context: PrescriptionSagaContext,
        reason: string,
      ): Readonly<Record<string, unknown>>
    }
  | { readonly kind: 'dead-letter' }

export interface Reaction {
  /** O evento que aciona este passo NESTE serviço. */
  readonly event: EventType
  readonly step: SagaStep
  /**
   * O contexto, RECONSTRUÍDO a partir do evento que chegou.
   *
   * É aqui que a coreografia paga o seu preço: cada reação precisa que o
   * evento carregue tudo o que o passo dela consome. Na orquestração o
   * mediador acumula; aqui, o que não viajar no payload não existe.
   */
  contextOf(body: unknown): PrescriptionSagaContext
  readonly onExhausted: Exhaustion
}

/** O que separa a mensagem do efeito. Ver o comentário do topo. */
export type StepInvocation = (
  step: SagaStep,
  context: PrescriptionSagaContext,
) => Promise<SagaContextPatch>

export interface ChoreographyDependencies<DB> {
  readonly database: Kysely<DB>
  readonly clock: Clock
  readonly eventIds: IdFactory
  readonly invoke: StepInvocation
  /** A tabela de reações DESTE serviço. Ela não menciona o passo seguinte. */
  readonly reactions: readonly Reaction[]
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function reactedEvents(reactions: readonly Reaction[]): readonly EventType[] {
  return reactions.map((reaction) => reaction.event)
}

export function sagaReactionHandler<DB>(
  dependencies: ChoreographyDependencies<DB>,
): DeliveryHandler {
  const byEvent = new Map<string, Reaction>()
  for (const reaction of dependencies.reactions) {
    if (byEvent.has(reaction.event)) {
      throw new Error(
        `two reactions in this service answer ${reaction.event}. One event, one step: two would ` +
          'make the order between them matter, and nothing declares that order.',
      )
    }
    byEvent.set(reaction.event, reaction)
  }

  return async (message: DeliveredMessage): Promise<DeliveryDecision> => {
    const reaction = byEvent.get(message.routingKey)
    if (reaction === undefined) {
      // O binding da fila e esta tabela discordam. Confirmar a mensagem seria
      // dizer que alguém a tratou.
      throw new Error(
        `this service's queue received routing key "${message.routingKey}", which no reaction of ` +
          'it answers. The binding and the reaction table disagree.',
      )
    }

    const context = reaction.contextOf(message.body)
    if (!isChoreographed(context.sagaId)) return 'ack'

    const step = reaction.step
    const attempt = (await countStepFailures(dependencies.database, context.sagaId, step.name)) + 1
    await recordSagaStep(dependencies.database, dependencies.clock, {
      sagaId: context.sagaId,
      variant: 'choreography',
      step: step.name,
      kind: step.kind,
      attempt,
      outcome: 'started',
    })

    try {
      await dependencies.invoke(step, context)
      await recordSagaStep(dependencies.database, dependencies.clock, {
        sagaId: context.sagaId,
        variant: 'choreography',
        step: step.name,
        kind: step.kind,
        attempt,
        outcome: 'completed',
      })
      return 'ack'
    } catch (error) {
      const reason = reasonOf(error)
      await recordSagaStep(dependencies.database, dependencies.clock, {
        sagaId: context.sagaId,
        variant: 'choreography',
        step: step.name,
        kind: step.kind,
        attempt,
        outcome: 'failed',
        detail: reason,
      })
      if (isRetryable(error) && attempt < MAXIMUM_ATTEMPTS) {
        // Devolve a mensagem à fila. A tentativa seguinte acontece quando o
        // pump for acionado de novo — explicitamente, nunca por temporizador.
        throw error
      }
      return giveUp(dependencies, reaction, context, reason, attempt)
    }
  }
}

async function giveUp<DB>(
  dependencies: ChoreographyDependencies<DB>,
  reaction: Reaction,
  context: PrescriptionSagaContext,
  reason: string,
  attempt: number,
): Promise<DeliveryDecision> {
  const step = reaction.step
  if (reaction.onExhausted.kind === 'dead-letter') {
    // A COMPENSAÇÃO PRESA. O registro é gravado E COMMITADO antes de a
    // mensagem ser recusada: é por isso que a decisão é um valor de retorno e
    // não uma exceção. A partir daqui a resolução é intervenção humana.
    await recordSagaStep(dependencies.database, dependencies.clock, {
      sagaId: context.sagaId,
      variant: 'choreography',
      step: step.name,
      kind: step.kind,
      attempt,
      outcome: 'compensation_failed',
      detail: reason,
    })
    return 'dead-letter'
  }

  const exhausted = reaction.onExhausted
  await dependencies.database.transaction().execute(async (transaction) => {
    await appendToOutbox(transaction, {
      eventId: await dependencies.eventIds.next(transaction),
      eventType: exhausted.eventType,
      correlationId: context.sagaId,
      occurredAt: isoUtc(dependencies.clock.now()),
      payloadVersion: CHOREOGRAPHY_PAYLOAD_VERSION,
      payload: exhausted.payload(context, reason),
    })
  })
  return 'ack'
}

/** A invocação de produção: chama o passo pelas portas do serviço. */
export function directInvocation(
  ports: Parameters<SagaStep['execute']>[0],
): StepInvocation {
  return async (step, context) => step.execute(ports, context)
}
