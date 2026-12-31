// AS TABELAS DO LABORATÓRIO, como tipo.
//
// NOMES NÃO QUALIFICADOS, como nos outros dois serviços: quem resolve o schema
// é o `search_path` do role, fixado pela migration 000
// (`ALTER ROLE laboratory_app SET search_path = laboratory, public`). Uma
// consulta que esqueça o schema cai no do próprio serviço em vez de atravessar
// a fronteira.
//
// AS TABELAS DO PRONTUÁRIO E DA FARMÁCIA NÃO ESTÃO AQUI, e a ausência não é
// esquecimento: este processo conecta como `laboratory_app`, que não tem
// `USAGE` em `ehr` nem em `pharmacy`. Declará-las faria o compilador aceitar
// uma consulta que o banco recusa com `42501`, e o tipo passaria a mentir
// sobre o que é alcançável.
//
// `patient_id` É TEXTO E NÃO CHAVE ESTRANGEIRA. O exame é pedido para um
// paciente, e o identificador do paciente nasce no Prontuário — mas não existe
// `REFERENCES ehr.patients` possível daqui, porque o Postgres recusaria a
// referência. É a fronteira aparecendo no DDL. A consequência medida está em
// `benchmark/patient-history/`: a chamada ao Laboratório NÃO depende da
// resposta do Prontuário, e a chamada à Farmácia depende, porque a Farmácia
// não tem o conceito de paciente e o Laboratório tem.
//
// `numeric` VOLTA COMO TEXTO, por decisão de `packages/persistence/src/type-parsers.ts`:
// decimal exato não vira binário num parser global. Por isso `value`,
// `reference_low` e `reference_high` são `string` aqui, e é por isso que o SDL
// os publica como `String`.
import { Kysely, type ColumnType } from 'kysely'
import { databaseFor, poolAs, type Environment } from '@hospital/persistence'
import type { Pool } from 'pg'

/** `timestamptz`: volta como `Date`, entra como ISO-8601 em texto. */
type Timestamp = ColumnType<Date, string, string>

/** `date`: volta como o TEXTO `YYYY-MM-DD`, porque é dia de calendário e não instante. */
type CalendarDay = string

export interface PanelsTable {
  code: string
  name: string
  specimen: 'blood' | 'urine'
  recorded_at: Timestamp
}

export interface AnalytesTable {
  code: string
  panel_code: string
  name: string
  unit: string
  reference_low: string
  reference_high: string
  /** A ordem em que o analito aparece no laudo. Explícita, para a resposta ser estável. */
  position: number
}

export interface ExamsTable {
  id: string
  patient_id: string
  panel_code: string
  status: 'collected' | 'resulted'
  requested_on: CalendarDay
  recorded_at: Timestamp
}

export interface ReportsTable {
  id: string
  exam_id: string
  conclusion: string
  signed_by: string
  reported_on: CalendarDay
  recorded_at: Timestamp
}

export interface MeasurementsTable {
  report_id: string
  analyte_code: string
  value: string
}

/**
 * O Laboratório GANHOU `outbox` e `inbox` NA FASE 4, e continua sem
 * `saga_log` — a assimetria é a decisão inteira.
 *
 * Ele não participa da saga de prescrição e por isso não tem log de saga. Mas
 * ele passou a PUBLICAR: `exam.requested` e `exam.reported` atravessam o
 * exchange porque o modelo de leitura precisa dos exames e consome do broker.
 * O que mudou não foi a opinião sobre outbox — foi a existência de um
 * consumidor.
 *
 * As duas tabelas NÃO aparecem neste tipo, como nos outros dois serviços:
 * quem escreve nelas é `packages/messaging`, com SQL não qualificado resolvido
 * por `search_path`. O inbox nasce e fica VAZIO: o Laboratório publica e não
 * consome.
 */
export interface LaboratoryDatabase {
  panels: PanelsTable
  analytes: AnalytesTable
  exams: ExamsTable
  reports: ReportsTable
  measurements: MeasurementsTable
}

export interface LaboratoryConnection {
  readonly pool: Pool
  readonly database: Kysely<LaboratoryDatabase>
}

export function openLaboratoryDatabase(environment: Environment): LaboratoryConnection {
  const pool = poolAs('laboratory_app', environment)
  return { pool, database: databaseFor<LaboratoryDatabase>('laboratory_app', pool, environment) }
}
