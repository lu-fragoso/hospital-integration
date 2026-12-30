// O MEDIADOR — a orquestração, que é o padrão Mediator do Capítulo 6 da
// ementa.
//
// Ele é a única coisa que conhece a sequência, e é um PROCESSO PRÓPRIO
// (`apps/orchestrator`), não uma pasta dentro de um serviço. Se ele morasse no
// Prontuário, o Prontuário seria o orquestrador por acidente de localização e
// a comparação da §7.2 ficaria viciada antes de começar.
//
// COMO ELE EXECUTA, e por que cada decisão:
//
//   * UM PASSO POR VEZ, EM ORDEM, pela porta. Toda chamada atravessa rede: o
//     Prontuário por REST, a Farmácia por gRPC. É isso que faz o interceptor
//     de falha do limite de transporte alcançar todos os sete passos dele.
//   * TENTATIVAS CONTADAS, NUNCA ESPERADAS. `MAXIMUM_ATTEMPTS` é o mesmo
//     número do consumidor coreografado, e não há `sleep` entre elas: dois
//     números diferentes fariam a comparação medir a política em vez da
//     variante, e uma espera faria a suíte medir a máquina. Uma RECUSA de
//     domínio não é tentada de novo — ver `failure.ts`.
//   * O LOG É ESCRITO ANTES E DEPOIS DE CADA TENTATIVA. `started` antes,
//     `completed` ou `failed` depois. É o `started` que distingue "a
//     compensação funcionou" de "a saga nunca chegou lá" — o primeiro dos três
//     guardas do plano.
//   * A COMPENSAÇÃO É A ORDEM INVERSA DOS PASSOS QUE TERMINARAM, e ela é
//     calculada a partir do que o LOG diz ter terminado, não de uma variável
//     local. Uma lista em memória diria o que o mediador acha que aconteceu; o
//     log diz o que ele gravou.
//
// O CASO EM QUE ELE NÃO SE RESOLVE SOZINHO. Quando uma COMPENSAÇÃO esgota as
// tentativas, o mediador grava `compensation_failed` com o nome do passo, grava
// no outbox o registro que vai para a dead-letter exchange — as duas coisas na
// MESMA transação —, e PARA. A saga não recebe `concluded`, a prescrição fica
// como estava, e a resolução passa a ser intervenção humana. Ele não tenta as
// compensações seguintes: a cadeia é uma ordem, e continuar depois de um elo
// preso produziria um estado que ninguém consegue descrever.
import type { Kysely } from 'kysely'
import {
  appendToOutbox,
  isoUtc,
  type Clock,
  type IdFactory,
} from '@hospital/messaging'
import {
  emptyContext,
  MAXIMUM_ATTEMPTS,
  type PrescriptionRequest,
  type PrescriptionSagaContext,
  type SagaContextPatch,
  type StepName,
} from '../context.ts'
import { isRetryable } from '../failure.ts'
import type { SagaPorts } from '../ports.ts'
import { withPatch, type SagaStep } from '../steps/step.ts'
import {
  completedSteps,
  readSagaLog,
  recordSagaStep,
  type SagaConclusion,
  type SagaLogEntry,
} from '../log/saga-log.ts'
import { compensationPlanFor, FORWARD_STEPS } from './sequence.ts'

export const ORCHESTRATION_PAYLOAD_VERSION = 1

export interface MediatorDependencies<DB> {
  readonly database: Kysely<DB>
  readonly clock: Clock
  /** Aloca `SAGA-O-00001`. O prefixo nomeia o alocador; ver `context.ts`. */
  readonly sagaIds: IdFactory
  readonly eventIds: IdFactory
  readonly ports: SagaPorts
}

export interface MediatorReport {
  readonly sagaId: string
  readonly variant: 'orchestration'
  /** `null` quando a saga NÃO foi concluída — o caso da compensação presa. */
  readonly conclusion: SagaConclusion | null
  readonly failedStep: StepName | null
  readonly reason: string | null
  /** O passo cuja COMPENSAÇÃO não terminou, quando houve um. */
  readonly compensationFailedAt: StepName | null
  readonly log: readonly SagaLogEntry[]
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class SagaMediator<DB> {
  constructor(private readonly dependencies: MediatorDependencies<DB>) {}

  async start(request: PrescriptionRequest): Promise<MediatorReport> {
    const sagaId = await this.dependencies.sagaIds.next(this.dependencies.database)
    let context: PrescriptionSagaContext = {
      ...emptyContext(sagaId),
      request,
    }

    for (const step of FORWARD_STEPS) {
      const attempt = await this.runStep(step, context)
      if (attempt.failed) {
        return this.compensate(context, step.name, attempt.reason)
      }
      context = withPatch(context, attempt.patch)
    }

    await this.conclude(context, 'fulfilled', FORWARD_STEPS[FORWARD_STEPS.length - 1] as SagaStep)
    return this.report(sagaId, 'fulfilled', null, null, null)
  }

  /**
   * Uma tentativa após a outra, até `MAXIMUM_ATTEMPTS`.
   *
   * O remendo devolvido pelo passo é o que avança o contexto. Numa falha ele
   * não existe, e o contexto fica como estava — que é exatamente o que a
   * compensação precisa: ela desfaz o que TERMINOU.
   */
  private async runStep(
    step: SagaStep,
    context: PrescriptionSagaContext,
  ): Promise<{ failed: boolean; reason: string; patch: SagaContextPatch }> {
    let reason = ''
    for (let attempt = 1; attempt <= MAXIMUM_ATTEMPTS; attempt += 1) {
      await this.record(context, step, attempt, 'started')
      try {
        const patch = await step.execute(this.dependencies.ports, context)
        await this.record(context, step, attempt, 'completed')
        return { failed: false, reason: '', patch }
      } catch (error) {
        reason = reasonOf(error)
        await this.record(context, step, attempt, 'failed', reason)
        // UMA RECUSA NÃO SE TENTA DE NOVO. Ver `failure.ts`: o estado do
        // mundo não mudou entre uma tentativa e a seguinte, e repetir só
        // encheria o log de falhas que são a mesma decisão.
        if (!isRetryable(error)) break
      }
    }
    return { failed: true, reason, patch: {} }
  }

  /**
   * Desfaz o que terminou, na ordem inversa.
   *
   * A lista de passos terminados vem do LOG lido do banco, não de uma variável
   * local. É a diferença entre "o que eu acho que executei" e "o que está
   * gravado", e é a segunda delas que um operador vai ler às três da manhã.
   */
  private async compensate(
    context: PrescriptionSagaContext,
    failedStep: StepName,
    reason: string,
  ): Promise<MediatorReport> {
    const compensating: PrescriptionSagaContext = { ...context, reason }
    const entries = await readSagaLog(this.dependencies.database, context.sagaId)
    const plan = compensationPlanFor(completedSteps(entries))

    for (const compensation of plan) {
      const attempt = await this.runStep(compensation, compensating)
      if (!attempt.failed) continue
      await this.giveUp(compensating, compensation, attempt.reason)
      return this.report(context.sagaId, null, failedStep, reason, compensation.name)
    }

    const last = plan[plan.length - 1]
    if (last !== undefined) {
      await this.conclude(compensating, 'compensated', last)
    } else {
      // Falha em S1: nada terminou, não há o que desfazer, e a saga está
      // concluída na mesma. "Nenhuma compensação" é um desfecho, não um buraco.
      await this.conclude(compensating, 'compensated', FORWARD_STEPS[0] as SagaStep)
    }
    return this.report(context.sagaId, 'compensated', failedStep, reason, null)
  }

  /**
   * A COMPENSAÇÃO PRESA. `compensation_failed` e o registro da DLQ na mesma
   * transação; nenhuma conclusão; nenhum passo seguinte.
   */
  private async giveUp(
    context: PrescriptionSagaContext,
    compensation: SagaStep,
    reason: string,
  ): Promise<void> {
    await this.dependencies.database.transaction().execute(async (transaction) => {
      await recordSagaStep(transaction, this.dependencies.clock, {
        sagaId: context.sagaId,
        variant: 'orchestration',
        step: compensation.name,
        kind: compensation.kind,
        attempt: MAXIMUM_ATTEMPTS,
        outcome: 'compensation_failed',
        detail: reason,
      })
      await appendToOutbox(transaction, {
        eventId: await this.dependencies.eventIds.next(transaction),
        eventType: 'saga.compensation.failed',
        correlationId: context.sagaId,
        occurredAt: isoUtc(this.dependencies.clock.now()),
        payloadVersion: ORCHESTRATION_PAYLOAD_VERSION,
        payload: { step: compensation.name, attempts: MAXIMUM_ATTEMPTS, reason },
      })
    })
  }

  private async conclude(
    context: PrescriptionSagaContext,
    conclusion: SagaConclusion,
    at: SagaStep,
  ): Promise<void> {
    await recordSagaStep(this.dependencies.database, this.dependencies.clock, {
      sagaId: context.sagaId,
      variant: 'orchestration',
      step: at.name,
      kind: at.kind,
      attempt: 1,
      outcome: 'concluded',
      detail: conclusion,
    })
  }

  private async record(
    context: PrescriptionSagaContext,
    step: SagaStep,
    attempt: number,
    outcome: 'started' | 'completed' | 'failed',
    detail?: string,
  ): Promise<void> {
    await recordSagaStep(this.dependencies.database, this.dependencies.clock, {
      sagaId: context.sagaId,
      variant: 'orchestration',
      step: step.name,
      kind: step.kind,
      attempt,
      outcome,
      ...(detail === undefined ? {} : { detail }),
    })
  }

  private async report(
    sagaId: string,
    conclusion: SagaConclusion | null,
    failedStep: StepName | null,
    reason: string | null,
    compensationFailedAt: StepName | null,
  ): Promise<MediatorReport> {
    return {
      sagaId,
      variant: 'orchestration',
      conclusion,
      failedStep,
      reason,
      compensationFailedAt,
      log: await readSagaLog(this.dependencies.database, sagaId),
    }
  }
}
