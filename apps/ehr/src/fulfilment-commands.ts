// OS DOIS COMANDOS DE DESFECHO DO PRONTUÁRIO — S4 e C1.
//
// Eles têm a forma que o repositório inteiro repete: uma transação, o inbox
// reivindicando `<sagaId>:<Step>`, o efeito, a linha de outbox. Os três
// commitam juntos.
//
// POR QUE O PRONTUÁRIO PRECISA DE INBOX AQUI, se na Fase 1 ele tinha um só
// consumidor: porque agora os mesmos comandos chegam por DOIS caminhos — o
// mediador os chama por REST, e o consumidor coreografado os executa ao reagir
// a um evento. Entrega duplicada é normal num dos dois e reenvio é normal no
// outro; a chave `<sagaId>:<Step>` é a mesma nos dois casos, e é por isso que
// a idempotência é UM mecanismo e não dois.
//
// A GUARDA É A MESMA DOS `UPDATE` DA FARMÁCIA: condição e mutação na mesma
// instrução, com o número de linhas afetadas como resposta. `status =
// 'pending'` no `WHERE` é o que impede uma receita já atendida de ser marcada
// não atendida por uma mensagem atrasada — e a restrição
// `prescriptions_fulfilment_is_consistent` do banco é a rede embaixo disso.
import { sql, type Kysely } from 'kysely'
import {
  parsePrescriptionFulfilled,
  parsePrescriptionUnfulfilled,
} from '@hospital/contracts'
import { appendToOutbox, isoUtc, processOnce, type Clock, type IdFactory } from '@hospital/messaging'
import type { EhrDatabase } from './database.ts'
import { PrescriptionNotPending, UnknownPrescription } from './errors.ts'
import { PAYLOAD_VERSION } from './issue-prescription.ts'

export const MARK_FULFILLED_CONSUMER = 'ehr.mark-prescription-fulfilled'
export const MARK_UNFULFILLED_CONSUMER = 'ehr.mark-prescription-unfulfilled'

export interface OutcomeDependencies {
  readonly database: Kysely<EhrDatabase>
  readonly clock: Clock
  readonly eventIds: IdFactory
}

export interface OutcomeResult {
  readonly prescriptionId: string
  readonly alreadyApplied: boolean
}

export interface MarkFulfilledCommand {
  readonly sagaId: string
  readonly prescriptionId: string
  readonly dispensationId: string
}

export interface MarkUnfulfilledCommand {
  readonly sagaId: string
  readonly prescriptionId: string
  readonly reason: string
}

export async function markPrescriptionFulfilled(
  dependencies: OutcomeDependencies,
  command: MarkFulfilledCommand,
): Promise<OutcomeResult> {
  return dependencies.database.transaction().execute(async (transaction) => {
    const once = await processOnce(
      transaction,
      MARK_FULFILLED_CONSUMER,
      `${command.sagaId}:MarkPrescriptionFulfilled`,
      dependencies.clock,
      async () => {
        const updated = await sql<{ id: string }>`
          UPDATE prescriptions
             SET status = 'fulfilled', dispensation_id = ${command.dispensationId}
           WHERE id = ${command.prescriptionId}
             AND saga_id = ${command.sagaId}
             AND status = 'pending'
          RETURNING id
        `.execute(transaction)
        if (updated.rows.length === 0) await refuse(transaction, command)

        const envelope = {
          eventId: await dependencies.eventIds.next(transaction),
          eventType: 'prescription.fulfilled' as const,
          correlationId: command.sagaId,
          occurredAt: isoUtc(dependencies.clock.now()),
          payloadVersion: PAYLOAD_VERSION,
          payload: {
            prescriptionId: command.prescriptionId,
            dispensationId: command.dispensationId,
          },
        }
        parsePrescriptionFulfilled(envelope)
        await appendToOutbox(transaction, envelope)
        return envelope.eventId
      },
    )
    return { prescriptionId: command.prescriptionId, alreadyApplied: !once.applied }
  })
}

export async function markPrescriptionUnfulfilled(
  dependencies: OutcomeDependencies,
  command: MarkUnfulfilledCommand,
): Promise<OutcomeResult> {
  return dependencies.database.transaction().execute(async (transaction) => {
    const once = await processOnce(
      transaction,
      MARK_UNFULFILLED_CONSUMER,
      `${command.sagaId}:MarkPrescriptionUnfulfilled`,
      dependencies.clock,
      async () => {
        const updated = await sql<{ id: string }>`
          UPDATE prescriptions
             SET status = 'unfulfilled'
           WHERE id = ${command.prescriptionId}
             AND saga_id = ${command.sagaId}
             AND status = 'pending'
          RETURNING id
        `.execute(transaction)
        if (updated.rows.length === 0) await refuse(transaction, command)

        // A NOTIFICAÇÃO DO PRESCRITOR É ESTE EVENTO, e o README diz isso com
        // estas palavras: "médico notificado" significa "evento publicado e
        // consumido". Nada aqui verifica que alguém LEU, e fingir que verifica
        // seria a compensação semanticamente incompleta disfarçada de completa.
        const envelope = {
          eventId: await dependencies.eventIds.next(transaction),
          eventType: 'prescription.unfulfilled' as const,
          correlationId: command.sagaId,
          occurredAt: isoUtc(dependencies.clock.now()),
          payloadVersion: PAYLOAD_VERSION,
          payload: { prescriptionId: command.prescriptionId, reason: command.reason },
        }
        parsePrescriptionUnfulfilled(envelope)
        await appendToOutbox(transaction, envelope)
        return envelope.eventId
      },
    )
    return { prescriptionId: command.prescriptionId, alreadyApplied: !once.applied }
  })
}

/**
 * Zero linhas afetadas tem DUAS causas, e confundi-las esconderia um erro de
 * correlação atrás de um erro de estado.
 */
async function refuse(
  transaction: Parameters<typeof appendToOutbox>[0],
  command: { readonly sagaId: string; readonly prescriptionId: string },
): Promise<never> {
  const found = await sql<{ status: string; saga_id: string }>`
    SELECT status, saga_id FROM prescriptions WHERE id = ${command.prescriptionId}
  `.execute(transaction)
  const row = found.rows[0]
  if (row === undefined) throw new UnknownPrescription(command.prescriptionId)
  throw new PrescriptionNotPending(command.prescriptionId, row.status, row.saga_id, command.sagaId)
}
