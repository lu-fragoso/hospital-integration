// AS TABELAS DA FARMÁCIA, como tipo.
//
// NOMES NÃO QUALIFICADOS. `reservations`, e não `pharmacy.reservations`. Quem
// resolve o schema é o `search_path` do role, fixado pela migration 000
// (`ALTER ROLE pharmacy_app SET search_path = pharmacy, public`). Ver
// `packages/persistence/src/database.ts` para o porquê: é o mesmo mecanismo
// que faz uma consulta esquecida cair no schema do próprio serviço em vez de
// atravessar a fronteira, e é o que permite a `packages/messaging` escrever no
// outbox dos dois serviços com um SQL só.
//
// AS TABELAS DO EHR NÃO ESTÃO AQUI, e a ausência não é esquecimento: este
// processo conecta como `pharmacy_app`, que não tem `USAGE` no schema `ehr`.
// Declará-las no tipo faria o compilador aceitar uma consulta que o banco
// recusa com 42501 — o tipo passaria a mentir sobre o que é alcançável.
import { Kysely, type ColumnType } from 'kysely'
import { databaseFor, poolAs, type Environment } from '@hospital/persistence'
import type { Pool } from 'pg'

/** `timestamptz`: volta como `Date`, entra como ISO-8601 em texto. */
type Timestamp = ColumnType<Date, string, string>

export interface StockItemsTable {
  medication_id: string
  label: string
  /** Unidades NA PRATELEIRA. */
  quantity: number
  /** Unidades já prometidas a alguma reserva e ainda não retiradas. */
  reserved: number
  recorded_at: Timestamp
}

export interface ReservationsTable {
  id: string
  saga_id: string
  prescription_id: string
  /**
   * `released` chegou com a Fase 2 e com a migration 011. Sem ele, uma reserva
   * compensada seria indistinguível de uma reserva nunca consumida, e o teste
   * de compensação teria de asserir sobre o estoque e torcer.
   */
  status: 'held' | 'consumed' | 'released'
  recorded_at: Timestamp
}

export interface ReservationItemsTable {
  reservation_id: string
  medication_id: string
  quantity: number
}

export interface DispensationsTable {
  id: string
  saga_id: string
  reservation_id: string
  prescription_id: string
  /** `cancelled` é o que C3 escreve. Ver a migration 011. */
  status: 'confirmed' | 'cancelled'
  recorded_at: Timestamp
}

/**
 * `outbox`, `inbox` e `saga_log` NÃO aparecem aqui de propósito: quem escreve nelas é
 * `packages/messaging`, com `sql` cru, pelo motivo explicado em
 * `packages/messaging/src/sql-executor.ts`. Declará-las também aqui criaria
 * duas descrições da mesma tabela, e duas descrições é como elas divergem.
 */
export interface PharmacyDatabase {
  stock_items: StockItemsTable
  reservations: ReservationsTable
  reservation_items: ReservationItemsTable
  dispensations: DispensationsTable
}

export interface PharmacyConnection {
  readonly pool: Pool
  readonly database: Kysely<PharmacyDatabase>
}

export function openPharmacyDatabase(environment: Environment): PharmacyConnection {
  const pool = poolAs('pharmacy_app', environment)
  return { pool, database: databaseFor<PharmacyDatabase>('pharmacy_app', pool, environment) }
}
