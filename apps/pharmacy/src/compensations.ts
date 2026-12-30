// AS DUAS COMPENSAÇÕES DA FARMÁCIA — C2 e C3.
//
// Elas têm EXATAMENTE a forma dos dois passos para a frente, e isso não é
// simetria decorativa: é o que faz uma compensação ser tão séria quanto o
// passo que ela desfaz.
//
//     UMA transação, e dentro dela:
//       1. o inbox reivindica `<sagaId>:<Step>`;
//       2. o efeito no estado, por `UPDATE` GUARDADO;
//       3. a linha de outbox com o evento.
//
// IDEMPOTÊNCIA É OBRIGATÓRIA AQUI, não desejável. Entrega duplicada é o
// comportamento NORMAL de um broker com confirmação em pelo menos uma vez, e
// uma compensação aplicada duas vezes devolveria o DOBRO à prateleira. O
// mecanismo é o mesmo dos comandos para a frente — a mesma tabela, a mesma
// chave —, porque duas implementações de "já vi isto" é como uma delas deixa
// de ser atômica.
//
// OS `UPDATE` SÃO GUARDADOS pelo mesmo motivo de `fulfilment.ts`: condição e
// mutação na mesma instrução. Zero linhas afetadas é a resposta — significa
// que a guarda recusou, e não que nada precisava ser feito.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE C3 DEVOLVE A RESERVA A `held` EM VEZ DE SOLTAR TUDO DE UMA VEZ.
//
// C3 desfaz S3 e só isso. S3 tirou da prateleira o que estava prometido; C3
// põe de volta na prateleira E volta a prometer. Quem desfaz a promessa é C2,
// que é a compensação de S2 e roda logo depois. Colapsar as duas faria a
// cadeia de compensação deixar de ser observável passo a passo — e é
// precisamente isso que esta fase existe para mostrar. Um `UPDATE` só
// devolveria o mesmo número e esconderia que houve duas compensações.
import { sql, type Transaction } from 'kysely'
import {
  parseDispensationCancelled,
  parseReservationReleased,
} from '@hospital/contracts'
import { appendToOutbox, isoUtc, processOnce } from '@hospital/messaging'
import type { PharmacyDatabase } from './database.ts'
import {
  DispensationAlreadyCancelled,
  ReservationNotHeld,
  UnknownDispensation,
  UnknownReservation,
} from './errors.ts'
import { PAYLOAD_VERSION, type FulfilmentDependencies } from './fulfilment.ts'

/** Um consumidor de inbox por passo, como nos dois comandos para a frente. */
export const RELEASE_RESERVATION_CONSUMER = 'pharmacy.release-reservation'
export const CANCEL_DISPENSATION_CONSUMER = 'pharmacy.cancel-dispensation'

export interface CompensationOutcome {
  readonly alreadyApplied: boolean
}

export interface ReleaseReservationCommand {
  readonly sagaId: string
  readonly reservationId: string
}

export interface CancelDispensationCommand {
  readonly sagaId: string
  readonly dispensationId: string
}

export async function releaseReservation(
  dependencies: FulfilmentDependencies,
  command: ReleaseReservationCommand,
): Promise<CompensationOutcome & { readonly reservationId: string }> {
  return dependencies.database.transaction().execute(async (transaction) => {
    const once = await processOnce(
      transaction,
      RELEASE_RESERVATION_CONSUMER,
      `${command.sagaId}:ReleaseReservation`,
      dependencies.clock,
      () => applyRelease(dependencies, transaction, command),
    )
    return { reservationId: command.reservationId, alreadyApplied: !once.applied }
  })
}

async function applyRelease(
  dependencies: FulfilmentDependencies,
  transaction: Transaction<PharmacyDatabase>,
  command: ReleaseReservationCommand,
): Promise<string> {
  const reservation = await transaction
    .selectFrom('reservations')
    .select(['id', 'saga_id', 'prescription_id', 'status'])
    .where('id', '=', command.reservationId)
    .executeTakeFirst()
  if (reservation === undefined) throw new UnknownReservation(command.reservationId)
  if (reservation.saga_id !== command.sagaId) {
    throw new Error(
      `reservation ${command.reservationId} belongs to ${reservation.saga_id} and the ` +
        `compensation carries ${command.sagaId}`,
    )
  }
  if (reservation.status !== 'held') {
    // `consumed` significa que S3 terminou e C3 ainda não rodou: soltar agora
    // devolveria à prateleira unidades que já saíram dela. `released` significa
    // que esta compensação já rodou, e chegar aqui com ela seria o inbox ter
    // falhado.
    throw new ReservationNotHeld(command.reservationId, reservation.status)
  }

  const items = await transaction
    .selectFrom('reservation_items')
    .select(['medication_id', 'quantity'])
    .where('reservation_id', '=', reservation.id)
    .orderBy('medication_id')
    .execute()

  for (const item of items) {
    const released = await sql<{ medication_id: string }>`
      UPDATE stock_items
         SET reserved = reserved - ${item.quantity}
       WHERE medication_id = ${item.medication_id}
         AND reserved >= ${item.quantity}
      RETURNING medication_id
    `.execute(transaction)
    if (released.rows.length === 0) {
      throw new Error(
        `${item.medication_id} could not be released for reservation ${reservation.id}: the ` +
          'promised units are not promised any more.',
      )
    }
  }

  await transaction
    .updateTable('reservations')
    .set({ status: 'released' })
    .where('id', '=', reservation.id)
    .where('status', '=', 'held')
    .execute()

  const envelope = {
    eventId: await dependencies.eventIds.next(transaction),
    eventType: 'reservation.released' as const,
    correlationId: command.sagaId,
    occurredAt: isoUtc(dependencies.clock.now()),
    payloadVersion: PAYLOAD_VERSION,
    payload: { reservationId: reservation.id, prescriptionId: reservation.prescription_id },
  }
  parseReservationReleased(envelope)
  await appendToOutbox(transaction, envelope)
  return reservation.id
}

export async function cancelDispensation(
  dependencies: FulfilmentDependencies,
  command: CancelDispensationCommand,
): Promise<CompensationOutcome & { readonly dispensationId: string }> {
  return dependencies.database.transaction().execute(async (transaction) => {
    const once = await processOnce(
      transaction,
      CANCEL_DISPENSATION_CONSUMER,
      `${command.sagaId}:CancelDispensation`,
      dependencies.clock,
      () => applyCancellation(dependencies, transaction, command),
    )
    return { dispensationId: command.dispensationId, alreadyApplied: !once.applied }
  })
}

async function applyCancellation(
  dependencies: FulfilmentDependencies,
  transaction: Transaction<PharmacyDatabase>,
  command: CancelDispensationCommand,
): Promise<string> {
  const dispensation = await transaction
    .selectFrom('dispensations')
    .select(['id', 'saga_id', 'reservation_id', 'prescription_id', 'status'])
    .where('id', '=', command.dispensationId)
    .executeTakeFirst()
  if (dispensation === undefined) throw new UnknownDispensation(command.dispensationId)
  if (dispensation.saga_id !== command.sagaId) {
    throw new Error(
      `dispensation ${command.dispensationId} belongs to ${dispensation.saga_id} and the ` +
        `compensation carries ${command.sagaId}`,
    )
  }
  if (dispensation.status !== 'confirmed') {
    throw new DispensationAlreadyCancelled(command.dispensationId)
  }

  const items = await transaction
    .selectFrom('reservation_items')
    .select(['medication_id', 'quantity'])
    .where('reservation_id', '=', dispensation.reservation_id)
    .orderBy('medication_id')
    .execute()

  for (const item of items) {
    // O INVERSO EXATO de S3, na mesma instrução: as unidades voltam à
    // prateleira E voltam a estar prometidas. Fazer as duas em instruções
    // separadas deixaria um instante em que `reserved > quantity`, que a
    // restrição do banco recusa.
    await sql`
      UPDATE stock_items
         SET quantity = quantity + ${item.quantity},
             reserved = reserved + ${item.quantity}
       WHERE medication_id = ${item.medication_id}
    `.execute(transaction)
  }

  await transaction
    .updateTable('dispensations')
    .set({ status: 'cancelled' })
    .where('id', '=', dispensation.id)
    .where('status', '=', 'confirmed')
    .execute()

  await transaction
    .updateTable('reservations')
    .set({ status: 'held' })
    .where('id', '=', dispensation.reservation_id)
    .where('status', '=', 'consumed')
    .execute()

  const envelope = {
    eventId: await dependencies.eventIds.next(transaction),
    eventType: 'dispensation.cancelled' as const,
    correlationId: command.sagaId,
    occurredAt: isoUtc(dependencies.clock.now()),
    payloadVersion: PAYLOAD_VERSION,
    payload: {
      dispensationId: dispensation.id,
      reservationId: dispensation.reservation_id,
      prescriptionId: dispensation.prescription_id,
    },
  }
  parseDispensationCancelled(envelope)
  await appendToOutbox(transaction, envelope)
  return dispensation.id
}
