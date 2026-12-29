// AS TABELAS DO PRONTUÁRIO, como tipo.
//
// Nomes não qualificados, resolvidos pelo `search_path` do role — ver
// `packages/persistence/src/database.ts`. As tabelas de `pharmacy` NÃO estão
// aqui, e a ausência não é esquecimento: este processo conecta como `ehr_app`,
// que não tem `USAGE` no schema `pharmacy`. Declará-las faria o compilador
// aceitar uma consulta que o banco recusa com `42501` — o tipo passaria a
// mentir sobre o que é alcançável, e o custo da §7.3 ficaria invisível
// exatamente onde ele precisa aparecer.
//
// `numeric` VOLTA COMO TEXTO, de propósito. Ver
// `packages/persistence/src/type-parsers.ts`: converter decimal exato em
// binário dentro do driver, para toda coluna numérica do sistema, é trocar
// exatidão por conveniência num lugar que ninguém revisa. A conversão é feita
// no repositório, onde o valor vira dose.
//
// `date` VOLTA COMO TEXTO pela mesma razão, e por uma pior: o parser padrão
// devolveria um instante à meia-noite LOCAL, e o dia de emissão de uma receita
// andaria conforme o fuso da máquina.
import { Kysely, type ColumnType } from 'kysely'
import { databaseFor, poolAs, type Environment } from '@hospital/persistence'
import type { Pool } from 'pg'

type Timestamp = ColumnType<Date, string, string>
/** `date`: dia de calendário, `YYYY-MM-DD`, texto nas duas direções. */
type CalendarDay = ColumnType<string, string, string>
/** `numeric`: decimal exato, texto nas duas direções. */
type Decimal = ColumnType<string, string | number, string | number>

export interface PatientsTable {
  id: string
  full_name: string
  recorded_at: Timestamp
  health_plan_id: string
}

export interface PatientAllergiesTable {
  patient_id: string
  active_ingredient: string
}

export interface PractitionersTable {
  id: string
  full_name: string
  crm: string
  controlled_license: boolean
  recorded_at: Timestamp
}

export interface MedicationsTable {
  id: string
  name: string
  active_ingredient: string
  controlled: boolean
  max_daily_dose: Decimal
  max_duration_days: number
  dose_unit: string
  recorded_at: Timestamp
}

export interface DrugInteractionsTable {
  one_ingredient: string
  other_ingredient: string
  severity: 'mild' | 'moderate' | 'severe'
}

export interface HealthPlanCoverageTable {
  health_plan_id: string
  active_ingredient: string
}

export interface PrescriptionsTable {
  id: string
  patient_id: string
  /** O CRM COMO ESTAVA NA RECEITA. Ver a migration 005: fato histórico, não duplicação. */
  prescriber_crm: string
  prescribed_by: string
  issued_on: CalendarDay
  renewed_from: string | null
  /**
   * A correlação do caminho para a frente. O nome vem do contrato
   * (`ReserveStockRequest.saga_id`); NESTA FASE NÃO HÁ SAGA — nada compensa,
   * não há log de saga. Ver o README e a migration 005.
   */
  saga_id: string
  /** O identificador da dispensação na Farmácia. Sem chave estrangeira: outro schema, outro role. */
  dispensation_id: string | null
  status: 'pending' | 'fulfilled' | 'unfulfilled'
  recorded_at: Timestamp
}

export interface PrescriptionItemsTable {
  prescription_id: string
  line_number: number
  medication_id: string
  active_ingredient: string
  controlled: boolean
  max_daily_dose: Decimal
  max_duration_days: number
  dose_unit: string
  dose_amount: Decimal
  frequency_per_day: number
  duration_days: number
  /** Unidades a dispensar — outra coisa que a posologia. Ver a migration 005. */
  quantity: number
  substitution_refusal_reason: string | null
}

/** `outbox` e `inbox` ficam de fora: quem escreve nelas é `packages/messaging`. */
export interface EhrDatabase {
  patients: PatientsTable
  patient_allergies: PatientAllergiesTable
  practitioners: PractitionersTable
  medications: MedicationsTable
  drug_interactions: DrugInteractionsTable
  health_plan_coverage: HealthPlanCoverageTable
  prescriptions: PrescriptionsTable
  prescription_items: PrescriptionItemsTable
}

export interface EhrConnection {
  readonly pool: Pool
  readonly database: Kysely<EhrDatabase>
}

export function openEhrDatabase(environment: Environment): EhrConnection {
  const pool = poolAs('ehr_app', environment)
  return { pool, database: databaseFor<EhrDatabase>('ehr_app', pool, environment) }
}

/**
 * `numeric` texto -> número, com a recusa explícita.
 *
 * Um `Number('abc')` silencioso vira `NaN`, e `NaN` atravessa aritmética sem
 * reclamar até aparecer como `null` num JSON. Aqui ele para.
 */
export function decimal(value: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) {
    throw new Error(`"${value}" came back from a numeric column and is not a number`)
  }
  return parsed
}
