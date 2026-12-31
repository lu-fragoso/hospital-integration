// AS TABELAS DO MODELO DE LEITURA, como tipo.
//
// NOMES NÃO QUALIFICADOS, como nos outros três serviços: quem resolve o schema
// é o `search_path` do role, fixado pela migration 000
// (`ALTER ROLE readmodel_app SET search_path = readmodel, public`).
//
// AS TABELAS DOS TRÊS SERVIÇOS NÃO ESTÃO AQUI, e a ausência é a decisão
// inteira. Este processo conecta como `readmodel_app`, que não tem `USAGE` em
// `ehr`, `pharmacy` nem `laboratory`. Um modelo de leitura que pudesse ler o
// schema dos serviços não seria CQRS: seria uma consulta com um nome bonito, e
// o `JOIN` que `yarn evidence:denied-join` demonstra negado passaria a rodar
// pela porta dos fundos. A projeção recebe os fatos pelo BROKER ou não os
// recebe.
//
// `outbox` NÃO EXISTE NESTE SCHEMA, e também é decisão: o modelo de leitura
// consome e não publica. Nada reage à saída da projeção — um evento
// `patient.history.projected` publicado para ninguém poria no grafo do
// `saga-debuggability` uma aresta que não existe.
import { Kysely, type ColumnType } from 'kysely'
import {
  databaseFor,
  poolAs,
  type DatabaseObservers,
  type Environment,
} from '@hospital/persistence'
import type { Pool } from 'pg'

/** `timestamptz`: volta como `Date`, entra como ISO-8601 em texto. */
type Timestamp = ColumnType<Date, string, string>

/**
 * `bigint` volta do driver como TEXTO, e fica texto aqui de propósito.
 *
 * `pg` não converte `int8` para `number` porque o intervalo não cabe, e este
 * repositório não instala um parser global para isso — ver
 * `packages/persistence/src/type-parsers.ts`. Quem precisa do número converte
 * explicitamente, onde a conversão é visível.
 */
type BigIntAsText = ColumnType<string, string | undefined, string>

/**
 * A RESPOSTA. Uma linha por entrada do histórico, com o estado que um serviço
 * publicou e o vínculo que o outro publicou na MESMA linha.
 */
export interface PatientHistoryTable {
  kind: 'exam' | 'prescription'
  entry_id: string
  patient_id: string
  status: string
  linked_id: string | null
}

/** O log do lado de leitura: todo envelope recebido, na ordem de chegada. */
export interface ProjectionJournalTable {
  position: BigIntAsText
  event_id: string
  event_type: string
  correlation_id: string
  occurred_at: Timestamp
  payload_version: number
  payload: ColumnType<Record<string, unknown>, string, string>
}

/** Até onde o journal já foi aplicado. Uma linha por projeção. */
export interface ProjectionStateTable {
  projection: string
  applied_position: BigIntAsText
}

/**
 * `inbox` fica de fora da interface, como nos outros três serviços: quem
 * escreve nela é `packages/messaging`, com SQL não qualificado.
 */
export interface ReadModelDatabase {
  patient_history: PatientHistoryTable
  projection_journal: ProjectionJournalTable
  projection_state: ProjectionStateTable
}

export interface ReadModelConnection {
  readonly pool: Pool
  readonly database: Kysely<ReadModelDatabase>
}

export function openReadModelDatabase(
  environment: Environment,
  observers: DatabaseObservers = {},
): ReadModelConnection {
  const pool = poolAs('readmodel_app', environment)
  return {
    pool,
    database: databaseFor<ReadModelDatabase>('readmodel_app', pool, environment, observers),
  }
}
