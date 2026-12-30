// O LADO DE LEITURA DA FARMÁCIA — e a assimetria que a §7.3 existe para
// mostrar.
//
// `dispensationsFor` recebe uma lista de IDENTIFICADORES DE PRESCRIÇÃO. Ela
// não recebe, e não pode receber, um identificador de paciente: a Farmácia não
// tem o conceito de paciente, e `pharmacy_app` não alcança o schema `ehr`.
//
// A consequência é o custo central do fan-out e está medida em
// `benchmark/patient-history/`: a composição do histórico de um paciente NÃO É
// PARALELIZÁVEL. A segunda chamada depende do resultado da primeira, porque só
// o Prontuário sabe quais prescrições são daquele paciente. Não é uma questão
// de latência de rede — é a forma do problema depois que os dados ficaram
// autônomos.
import type { Kysely } from 'kysely'
import type { PharmacyDatabase } from './database.ts'

export interface DispensationView {
  readonly dispensationId: string
  readonly prescriptionId: string
  readonly reservationId: string
}

export async function dispensationsFor(
  database: Kysely<PharmacyDatabase>,
  prescriptionIds: readonly string[],
): Promise<readonly DispensationView[]> {
  if (prescriptionIds.length === 0) return []
  const rows = await database
    .selectFrom('dispensations')
    .select(['id', 'prescription_id', 'reservation_id'])
    .where('prescription_id', 'in', [...prescriptionIds])
    // Ordem EXPLÍCITA. Sem ela o Postgres pode devolver as linhas em ordens
    // diferentes entre duas execuções, e o `results.json` do benchmark — que o
    // CI guarda com `git diff --exit-code` — deixaria de regenerar idêntico.
    .orderBy('id')
    .execute()
  return rows.map((row) => ({
    dispensationId: row.id,
    prescriptionId: row.prescription_id,
    reservationId: row.reservation_id,
  }))
}

export interface StockView {
  readonly medicationId: string
  readonly label: string
  readonly quantity: number
  readonly reserved: number
  /** O que se pode prometer agora. É derivado, e por isso não existe como coluna. */
  readonly available: number
}

export async function stockOf(
  database: Kysely<PharmacyDatabase>,
  medicationIds: readonly string[],
): Promise<readonly StockView[]> {
  let query = database
    .selectFrom('stock_items')
    .select(['medication_id', 'label', 'quantity', 'reserved'])
    .orderBy('medication_id')
  if (medicationIds.length > 0) {
    query = query.where('medication_id', 'in', [...medicationIds])
  }
  const rows = await query.execute()
  return rows.map((row) => ({
    medicationId: row.medication_id,
    label: row.label,
    quantity: row.quantity,
    reserved: row.reserved,
    available: row.quantity - row.reserved,
  }))
}

export interface ReservationView {
  readonly reservationId: string
  readonly sagaId: string
  readonly prescriptionId: string
  readonly status: 'held' | 'consumed' | 'released'
  readonly lines: readonly { readonly medicationId: string; readonly quantity: number }[]
}

export async function reservationOf(
  database: Kysely<PharmacyDatabase>,
  reservationId: string,
): Promise<ReservationView | null> {
  const reservation = await database
    .selectFrom('reservations')
    .select(['id', 'saga_id', 'prescription_id', 'status'])
    .where('id', '=', reservationId)
    .executeTakeFirst()
  if (reservation === undefined) return null
  const lines = await database
    .selectFrom('reservation_items')
    .select(['medication_id', 'quantity'])
    .where('reservation_id', '=', reservationId)
    .orderBy('medication_id')
    .execute()
  return {
    reservationId: reservation.id,
    sagaId: reservation.saga_id,
    prescriptionId: reservation.prescription_id,
    status: reservation.status,
    lines: lines.map((line) => ({ medicationId: line.medication_id, quantity: line.quantity })),
  }
}
