// RESERVA E DISPENSAÇÃO — os dois comandos que a Farmácia aceita.
//
// São os passos S2 e S3 da saga de prescrição, e as compensações que os
// desfazem estão em `compensations.ts`, com a mesma forma. Quando o estoque
// não dá, o comando FALHA com `InsufficientStock` — e é essa recusa, que é
// DADO e não injeção, que a Fase 2 transforma em compensação: o seed tem
// `MED-00003` com uma unidade na prateleira e o cenário pede cinco.
//
// ───────────────────────────────────────────────────────────────────────────
// A FORMA DAS DUAS OPERAÇÕES É A MESMA, e é o padrão que o repositório inteiro
// repete:
//
//     UMA transação, e dentro dela:
//       1. o inbox reivindica `<sagaId>:<Step>` — se já era conhecido, nada
//          acontece e o resultado anterior é lido de volta;
//       2. o efeito no estado;
//       3. a linha de outbox com o evento.
//
// Os três commitam juntos. Não existe estado sem evento, não existe evento sem
// estado, e não existe efeito duas vezes.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE AS DUAS ATUALIZAÇÕES DE ESTOQUE SÃO `sql` CRU NUM ARQUIVO QUE USA O
// CONSTRUTOR TIPADO NO RESTO.
//
// `UPDATE ... WHERE quantity - reserved >= $n` é uma atualização GUARDADA: a
// condição e a mutação são a MESMA instrução, e é isso que a torna atômica sob
// concorrência. Ler o saldo, decidir em TypeScript e depois atualizar abre uma
// janela entre a leitura e a escrita — e a janela é onde duas reservas
// simultâneas prometem a mesma última unidade. O número de linhas afetadas é a
// resposta: zero significa que a guarda recusou.
import { sql, type Kysely, type Transaction } from 'kysely'
import {
  parseDispensationConfirmed,
  parseStockReserved,
  type PrescriptionLineContract,
} from '@hospital/contracts'
import { appendToOutbox, isoUtc, processOnce, type Clock, type IdFactory } from '@hospital/messaging'
import type { PharmacyDatabase } from './database.ts'
import {
  InsufficientStock,
  ReservationAlreadyConsumed,
  UnknownMedication,
  UnknownReservation,
} from './errors.ts'

/**
 * Os nomes de consumidor do inbox. Literais, e um por passo: a chave do inbox
 * é `(consumer, message_id)`, e dois passos da mesma correlação precisam cada
 * um da sua marca.
 */
export const RESERVE_STOCK_CONSUMER = 'pharmacy.reserve-stock'
export const CONFIRM_DISPENSATION_CONSUMER = 'pharmacy.confirm-dispensation'

/** A versão de payload que esta fase publica. Sobe quando um payload mudar de forma. */
export const PAYLOAD_VERSION = 1

export interface FulfilmentDependencies {
  readonly database: Kysely<PharmacyDatabase>
  readonly clock: Clock
  readonly reservationIds: IdFactory
  readonly dispensationIds: IdFactory
  readonly eventIds: IdFactory
}

export interface RequestedItem {
  readonly medicationId: string
  readonly quantity: number
}

export interface ReserveStockCommand {
  readonly sagaId: string
  readonly prescriptionId: string
  readonly items: readonly RequestedItem[]
}

export interface ReserveStockOutcome {
  readonly reservationId: string
  /**
   * `true` quando o comando já tinha sido aplicado e esta chamada não mudou
   * nada. Sem este campo, quem chama não consegue distinguir "reservei agora"
   * de "já estava reservado", e a deduplicação ficaria invisível.
   */
  readonly alreadyApplied: boolean
}

export interface ConfirmDispensationCommand {
  readonly sagaId: string
  readonly reservationId: string
}

export interface ConfirmDispensationOutcome {
  readonly dispensationId: string
  readonly alreadyApplied: boolean
}

export async function reserveStock(
  dependencies: FulfilmentDependencies,
  command: ReserveStockCommand,
): Promise<ReserveStockOutcome> {
  if (command.items.length === 0) {
    throw new Error('a reservation with no item reserves nothing')
  }
  return dependencies.database.transaction().execute(async (transaction) => {
    const once = await processOnce(
      transaction,
      RESERVE_STOCK_CONSUMER,
      `${command.sagaId}:ReserveStock`,
      dependencies.clock,
      () => applyReservation(dependencies, transaction, command),
    )
    if (once.applied && once.value !== null) {
      return { reservationId: once.value, alreadyApplied: false }
    }
    // Já era conhecido. O identificador anterior é lido de volta pela
    // correlação, para que a resposta a um reenvio seja IGUAL à primeira — um
    // comando idempotente que devolvesse outro identificador não seria
    // idempotente do ponto de vista de quem chama.
    const existing = await transaction
      .selectFrom('reservations')
      .select('id')
      .where('saga_id', '=', command.sagaId)
      .executeTakeFirst()
    if (existing === undefined) {
      throw new Error(
        `${command.sagaId} is marked as reserved in the inbox but has no reservation. The inbox ` +
          'row and the effect are written in one transaction, so this state cannot be reached by ' +
          'the code in this repository.',
      )
    }
    return { reservationId: existing.id, alreadyApplied: true }
  })
}

async function applyReservation(
  dependencies: FulfilmentDependencies,
  transaction: Transaction<PharmacyDatabase>,
  command: ReserveStockCommand,
): Promise<string> {
  const recordedAt = isoUtc(dependencies.clock.now())
  const reservationId = await dependencies.reservationIds.next(transaction)

  await transaction
    .insertInto('reservations')
    .values({
      id: reservationId,
      saga_id: command.sagaId,
      prescription_id: command.prescriptionId,
      status: 'held',
      recorded_at: recordedAt,
    })
    .execute()

  const lines: PrescriptionLineContract[] = []
  for (const item of command.items) {
    // A atualização guardada. Ver o comentário do topo.
    const held = await sql<{ medication_id: string }>`
      UPDATE stock_items
         SET reserved = reserved + ${item.quantity}
       WHERE medication_id = ${item.medicationId}
         AND quantity - reserved >= ${item.quantity}
      RETURNING medication_id
    `.execute(transaction)

    if (held.rows.length === 0) {
      // Zero linhas tem DUAS causas, e confundi-las esconderia um erro de
      // catálogo atrás de um erro de estoque.
      const current = await transaction
        .selectFrom('stock_items')
        .select(['quantity', 'reserved'])
        .where('medication_id', '=', item.medicationId)
        .executeTakeFirst()
      if (current === undefined) throw new UnknownMedication(item.medicationId)
      throw new InsufficientStock(
        item.medicationId,
        item.quantity,
        current.quantity - current.reserved,
      )
    }

    await transaction
      .insertInto('reservation_items')
      .values({
        reservation_id: reservationId,
        medication_id: item.medicationId,
        quantity: item.quantity,
      })
      .execute()
    lines.push({ medicationId: item.medicationId, quantity: item.quantity })
  }

  const envelope = {
    eventId: await dependencies.eventIds.next(transaction),
    eventType: 'stock.reserved' as const,
    correlationId: command.sagaId,
    occurredAt: recordedAt,
    payloadVersion: PAYLOAD_VERSION,
    payload: { reservationId, prescriptionId: command.prescriptionId, lines },
  }
  // O evento é VALIDADO CONTRA O CONTRATO antes de ser gravado. Um payload
  // malformado descoberto no consumidor é um evento que já está no broker e
  // já não pode ser desfeito; descoberto aqui, ele derruba a transação que o
  // produziu e o estado não existe.
  parseStockReserved(envelope)
  await appendToOutbox(transaction, envelope)
  return reservationId
}

export async function confirmDispensation(
  dependencies: FulfilmentDependencies,
  command: ConfirmDispensationCommand,
): Promise<ConfirmDispensationOutcome> {
  return dependencies.database.transaction().execute(async (transaction) => {
    const once = await processOnce(
      transaction,
      CONFIRM_DISPENSATION_CONSUMER,
      `${command.sagaId}:ConfirmDispensation`,
      dependencies.clock,
      () => applyDispensation(dependencies, transaction, command),
    )
    if (once.applied && once.value !== null) {
      return { dispensationId: once.value, alreadyApplied: false }
    }
    const existing = await transaction
      .selectFrom('dispensations')
      .select('id')
      .where('saga_id', '=', command.sagaId)
      .executeTakeFirst()
    if (existing === undefined) {
      throw new Error(
        `${command.sagaId} is marked as dispensed in the inbox but has no dispensation.`,
      )
    }
    return { dispensationId: existing.id, alreadyApplied: true }
  })
}

async function applyDispensation(
  dependencies: FulfilmentDependencies,
  transaction: Transaction<PharmacyDatabase>,
  command: ConfirmDispensationCommand,
): Promise<string> {
  const reservation = await transaction
    .selectFrom('reservations')
    .select(['id', 'saga_id', 'prescription_id', 'status'])
    .where('id', '=', command.reservationId)
    .executeTakeFirst()
  if (reservation === undefined) throw new UnknownReservation(command.reservationId)
  if (reservation.status !== 'held') {
    // `consumed` é uma reserva já gasta; `released` é uma reserva que a
    // compensação C2 já soltou, e dispensar depois de soltar entregaria o que
    // já voltou à prateleira.
    throw new ReservationAlreadyConsumed(command.reservationId)
  }
  if (reservation.saga_id !== command.sagaId) {
    // Correlação e reserva têm de pertencer ao mesmo fluxo. Aceitar a
    // divergência deixaria um fluxo consumir a reserva de outro, e a
    // dispensação apareceria correlacionada ao pedido errado.
    throw new Error(
      `reservation ${command.reservationId} belongs to ${reservation.saga_id} and the command ` +
        `carries ${command.sagaId}`,
    )
  }

  const recordedAt = isoUtc(dependencies.clock.now())
  const dispensationId = await dependencies.dispensationIds.next(transaction)

  await transaction
    .insertInto('dispensations')
    .values({
      id: dispensationId,
      saga_id: command.sagaId,
      reservation_id: reservation.id,
      prescription_id: reservation.prescription_id,
      // Explícito, nunca pelo `DEFAULT` do banco: o estado de uma dispensação
      // é decisão de quem a confirma. A migration 011 derruba o default logo
      // depois de usá-lo para preencher as linhas já gravadas.
      status: 'confirmed',
      recorded_at: recordedAt,
    })
    .execute()

  await transaction
    .updateTable('reservations')
    .set({ status: 'consumed' })
    .where('id', '=', reservation.id)
    .where('status', '=', 'held')
    .execute()

  const items = await transaction
    .selectFrom('reservation_items')
    .select(['medication_id', 'quantity'])
    .where('reservation_id', '=', reservation.id)
    .orderBy('medication_id')
    .execute()

  for (const item of items) {
    // A segunda atualização guardada: a retirada baixa a prateleira E libera o
    // que estava prometido, numa instrução só. Separá-las deixaria um instante
    // em que `reserved > quantity`, que a restrição do banco recusa — e a
    // recusa apareceria como erro de constraint em vez de como o que é.
    const taken = await sql<{ medication_id: string }>`
      UPDATE stock_items
         SET quantity = quantity - ${item.quantity},
             reserved = reserved - ${item.quantity}
       WHERE medication_id = ${item.medication_id}
         AND reserved >= ${item.quantity}
         AND quantity >= ${item.quantity}
      RETURNING medication_id
    `.execute(transaction)
    if (taken.rows.length === 0) {
      throw new Error(
        `${item.medication_id} could not be taken from the shelf for reservation ` +
          `${reservation.id}: the held units are no longer there.`,
      )
    }
  }

  const envelope = {
    eventId: await dependencies.eventIds.next(transaction),
    eventType: 'dispensation.confirmed' as const,
    correlationId: command.sagaId,
    occurredAt: recordedAt,
    payloadVersion: PAYLOAD_VERSION,
    payload: {
      dispensationId,
      reservationId: reservation.id,
      prescriptionId: reservation.prescription_id,
    },
  }
  parseDispensationConfirmed(envelope)
  await appendToOutbox(transaction, envelope)
  return dispensationId
}
