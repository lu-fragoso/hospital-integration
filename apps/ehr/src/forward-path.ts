// O CAMINHO PARA A FRENTE — e ele NÃO É UMA SAGA.
//
// Quatro passos acontecem: a prescrição é emitida, o estoque é reservado, a
// dispensação é confirmada e a prescrição é marcada atendida. O que falta para
// isto ser uma saga está escrito aqui para que ninguém leia o diagrama e
// conclua outra coisa:
//
//   * NÃO HÁ COMPENSAÇÃO. Se `ConfirmDispensation` falhar depois de
//     `ReserveStock` ter funcionado, a reserva fica `held` para sempre e a
//     prescrição fica `pending`. Esse buraco é exatamente o que a Fase 2
//     fecha, e deixá-lo visível vale mais do que escondê-lo atrás de um
//     try/catch que parecesse resolver.
//   * NÃO HÁ LOG DE SAGA. Não existe tabela que diga em que passo um fluxo
//     parou; existe o estado da prescrição e existem os eventos no outbox.
//   * NÃO HÁ INJEÇÃO DE FALHA. Nenhum teste desta fase consegue forçar uma
//     falha no meio do fluxo de propósito, então nenhum teste desta fase pode
//     ser citado como evidência de compensação.
//   * E A SEQUÊNCIA MORA DENTRO DO PRONTUÁRIO, que é precisamente o que a
//     Fase 2 vai desfazer: `packages/saga` existe para que a orquestração não
//     pertença a nenhum dos serviços — se ela morasse aqui, o EHR seria o
//     orquestrador por acidente de localização e a comparação com a
//     coreografia ficaria viciada.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE O PRONTUÁRIO CONSOME O PRÓPRIO EVENTO.
//
// `POST /prescriptions` commita estado e evento e responde `pending`. Quem
// dispara os comandos é o consumidor de `prescription.created`. Não é rodeio:
// é o que faz a resposta HTTP não depender de a Farmácia estar de pé, e é o
// que dá ao reenvio um caminho — a mensagem volta para a fila e o fluxo
// recomeça de onde parou, sem ninguém ter de repetir a requisição.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE `prescription.created` NÃO PASSA PELO INBOX E `dispensation.confirmed`
// PASSA. É a distinção que torna o inbox uma decisão em vez de um hábito:
//
//   * o efeito de `prescription.created` é REMOTO — dois comandos gRPC. Marcar
//     "já processei" numa transação local e só depois chamar a Farmácia
//     deixaria a marca gravada mesmo quando a chamada falhasse, e a mensagem
//     seria confirmada sem o efeito ter acontecido. A proteção correta contra
//     a entrega dupla aqui é a IDEMPOTÊNCIA DO COMANDO, que a Farmácia garante
//     pelo inbox dela, com a chave `<saga_id>:<step>` que o próprio `.proto`
//     declara;
//   * o efeito de `dispensation.confirmed` é LOCAL — um `UPDATE` e uma linha
//     de outbox. Aí a marca e o efeito commitam juntos, que é o que o inbox
//     existe para fazer.
import type { Kysely } from 'kysely'
import {
  parseDispensationConfirmed,
  parsePrescriptionCreated,
  parsePrescriptionFulfilled,
  type EventType,
} from '@hospital/contracts'
import {
  appendToOutbox,
  isoUtc,
  processOnce,
  topologyPrefixOf,
  type BrokerEnvironment,
  type Clock,
  type DeliveredMessage,
  type DeliveryHandler,
  type IdFactory,
} from '@hospital/messaging'
import type { EhrDatabase } from './database.ts'
import { ForwardPathStopped, UnknownPrescription } from './errors.ts'
import { PAYLOAD_VERSION } from './issue-prescription.ts'
import type { PharmacyCommandClient } from './pharmacy-client.ts'

/**
 * A fila do Prontuário e as chaves que ela recebe.
 *
 * O nome base é fixo; o PREFIXO vem do ambiente (`topologyPrefixOf`) e nomeia
 * também o exchange, de modo que a instância do compose e a que a suíte sobe
 * para exercitar sejam dois sistemas inteiros e isolados. Ver
 * `packages/messaging/src/broker.ts`.
 */
export const PRESCRIPTION_FLOW_QUEUE_BASE = 'ehr.prescription-flow'

export function prescriptionFlowQueue(environment: BrokerEnvironment): string {
  return `${topologyPrefixOf(environment)}${PRESCRIPTION_FLOW_QUEUE_BASE}`
}

export const PRESCRIPTION_FLOW_ROUTING_KEYS: readonly EventType[] = [
  'prescription.created',
  'dispensation.confirmed',
]

/** O nome do consumidor no inbox. Ver o comentário do topo sobre quem passa por ele. */
export const FULFILMENT_CONSUMER = 'ehr.fulfilment'

export interface ForwardPathDependencies {
  readonly database: Kysely<EhrDatabase>
  readonly pharmacy: PharmacyCommandClient
  readonly clock: Clock
  readonly eventIds: IdFactory
}

export function prescriptionFlowHandler(
  dependencies: ForwardPathDependencies,
): DeliveryHandler {
  return async (message: DeliveredMessage): Promise<void> => {
    switch (message.routingKey) {
      case 'prescription.created':
        await driveFulfilment(dependencies, message.body)
        return
      case 'dispensation.confirmed':
        await recordFulfilment(dependencies, message.body)
        return
      default:
        // Uma chave que a fila não deveria receber significa que o binding e
        // este `switch` discordam. Seguir em frente seria confirmar uma
        // mensagem que ninguém tratou.
        throw new Error(
          `the prescription flow queue received routing key "${message.routingKey}", which this ` +
            'handler does not know. The binding and the handler disagree.',
        )
    }
  }
}

async function driveFulfilment(
  dependencies: ForwardPathDependencies,
  body: unknown,
): Promise<void> {
  const event = parsePrescriptionCreated(body)
  const sagaId = event.correlationId
  const prescriptionId = event.payload.prescriptionId

  let reservationId: string
  try {
    const reserved = await dependencies.pharmacy.reserveStock({
      sagaId,
      prescriptionId,
      items: event.payload.lines.map((line) => ({
        medicationId: line.medicationId,
        quantity: line.quantity,
      })),
    })
    reservationId = reserved.reservationId
  } catch (error) {
    throw new ForwardPathStopped(
      prescriptionId,
      'ReserveStock',
      error instanceof Error ? error.message : String(error),
    )
  }

  try {
    await dependencies.pharmacy.confirmDispensation({ sagaId, reservationId })
  } catch (error) {
    // AQUI ESTÁ O BURACO QUE A FASE 2 FECHA: a reserva ficou `held` e nada a
    // libera. Está nomeado em vez de escondido.
    throw new ForwardPathStopped(
      prescriptionId,
      'ConfirmDispensation',
      `${error instanceof Error ? error.message : String(error)} — reservation ${reservationId} ` +
        'stays held, and nothing in this phase releases it',
    )
  }
}

async function recordFulfilment(
  dependencies: ForwardPathDependencies,
  body: unknown,
): Promise<void> {
  const event = parseDispensationConfirmed(body)
  await dependencies.database.transaction().execute(async (transaction) => {
    await processOnce(
      transaction,
      FULFILMENT_CONSUMER,
      event.eventId,
      dependencies.clock,
      async () => {
        const updated = await transaction
          .updateTable('prescriptions')
          .set({
            status: 'fulfilled',
            dispensation_id: event.payload.dispensationId,
          })
          .where('id', '=', event.payload.prescriptionId)
          .where('status', '=', 'pending')
          .executeTakeFirst()
        if (updated.numUpdatedRows === 0n) {
          // Ou a prescrição não é desta base, ou ela já não estava `pending`.
          // As duas são erro: a primeira é um evento correlacionado errado, a
          // segunda é um estado que o inbox deveria ter impedido.
          throw new UnknownPrescription(event.payload.prescriptionId)
        }

        const envelope = {
          eventId: await dependencies.eventIds.next(transaction),
          eventType: 'prescription.fulfilled' as const,
          correlationId: event.correlationId,
          occurredAt: isoUtc(dependencies.clock.now()),
          payloadVersion: PAYLOAD_VERSION,
          payload: {
            prescriptionId: event.payload.prescriptionId,
            dispensationId: event.payload.dispensationId,
          },
        }
        parsePrescriptionFulfilled(envelope)
        await appendToOutbox(transaction, envelope)
        return envelope.eventId
      },
    )
  })
}
