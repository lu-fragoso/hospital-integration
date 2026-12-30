// O LOG DE SAGA — a única coisa que transforma "a compensação funcionou" numa
// afirmação verificável.
//
// O PRIMEIRO DOS TRÊS GUARDAS do plano é este: "que o passo compensado de fato
// executou. O log de saga lido do banco contém a conclusão de S2 antes da
// falha de S3. Sem isso, 'a compensação funcionou' pode significar 'a saga
// nunca chegou lá'." Então todo teste de compensação lê daqui, do Postgres de
// verdade, e nunca de um contador em memória.
//
// QUEM ESCREVE É QUEM EXECUTA. Na orquestração, o mediador — e o log inteiro
// de uma saga fica em `saga.saga_log`. Na coreografia, cada serviço — e o log
// fica partido entre `ehr.saga_log` e `pharmacy.saga_log`, que nenhum role
// alcança ao mesmo tempo. Reconstruir uma saga coreografada custa duas
// conexões com dois roles, pela mesma recusa `42501` da §7.3. Essa diferença
// não foi inventada para a medição: ela é o que "nenhum componente conhece a
// sequência" custa, e é o que `benchmark/saga-debuggability/` conta.
//
// O SQL É CRU E NÃO QUALIFICADO, pela mesma razão que o do outbox: a tabela
// tem o mesmo nome em três schemas, e quem resolve o schema é o `search_path`
// do role. Um nome qualificado aqui faria este módulo escrever sempre no mesmo
// lugar, e o fragmento da Farmácia acabaria no schema do Prontuário.
//
// NENHUM RELÓGIO É LIDO AQUI. `recordedAt` vem do `Clock` injetado, como em
// todo lugar deste repositório.
import { sql } from 'kysely'
import { isoUtc, type Clock, type SqlExecutor } from '@hospital/messaging'
import { isStepName, type SagaVariant, type StepName } from '../context.ts'
import type { StepKind } from '../steps/step.ts'

/**
 * Os desfechos possíveis de uma entrada. A lista é a mesma do `CHECK` das
 * migrations 010, 011 e 012 — se as duas divergirem, o banco recusa a escrita
 * e o teste fica vermelho na primeira tentativa, que é onde se quer descobrir.
 */
export const SAGA_OUTCOMES = [
  'started',
  'completed',
  'failed',
  'compensation_failed',
  'concluded',
] as const

export type SagaOutcome = (typeof SAGA_OUTCOMES)[number]

/** Como a saga terminou, quando ela termina. Detalhe da entrada `concluded`. */
export const SAGA_CONCLUSIONS = ['fulfilled', 'compensated'] as const

export type SagaConclusion = (typeof SAGA_CONCLUSIONS)[number]

export interface SagaLogEntry {
  readonly sagaId: string
  /** Ordem de gravação DENTRO deste fragmento. Nunca ordem de acontecimento entre serviços. */
  readonly sequence: number
  readonly variant: SagaVariant
  readonly step: StepName
  readonly kind: StepKind
  readonly attempt: number
  readonly outcome: SagaOutcome
  readonly detail: string | null
  readonly recordedAt: string
}

export interface SagaLogRecord {
  readonly sagaId: string
  readonly variant: SagaVariant
  readonly step: StepName
  readonly kind: StepKind
  readonly attempt: number
  readonly outcome: SagaOutcome
  readonly detail?: string
}

interface SagaLogRow {
  readonly saga_id: string
  readonly sequence: string
  readonly variant: string
  readonly step: string
  readonly kind: string
  readonly attempt: number
  readonly outcome: string
  readonly detail: string | null
  readonly recorded_at: Date
}

export async function recordSagaStep(
  executor: SqlExecutor,
  clock: Clock,
  record: SagaLogRecord,
): Promise<void> {
  if (!Number.isInteger(record.attempt) || record.attempt < 1) {
    throw new Error(`attempt ${record.attempt} is not an attempt number`)
  }
  await sql`
    INSERT INTO saga_log (saga_id, variant, step, kind, attempt, outcome, detail, recorded_at)
    VALUES (${record.sagaId}, ${record.variant}, ${record.step}, ${record.kind},
            ${record.attempt}, ${record.outcome}, ${record.detail ?? null},
            ${isoUtc(clock.now())}::timestamptz)
  `.execute(executor)
}

/**
 * O fragmento de log desta base para uma saga, EM ORDEM DE GRAVAÇÃO.
 *
 * `ORDER BY saga_log.sequence` é qualificado de propósito. A Fase 1 perdeu uma
 * rodada com um `ORDER BY` que o Postgres resolveu contra um APELIDO DE SAÍDA
 * em vez da coluna, e a ordenação virou textual (`'10'` antes de `'9'`).
 * Qualificar é o que impede qualquer apelido futuro de sequestrá-la.
 */
export async function readSagaLog(
  executor: SqlExecutor,
  sagaId: string,
): Promise<readonly SagaLogEntry[]> {
  const result = await sql<SagaLogRow>`
    SELECT saga_id, sequence::text AS sequence, variant, step, kind, attempt, outcome, detail,
           recorded_at
      FROM saga_log
     WHERE saga_id = ${sagaId}
     ORDER BY saga_log.sequence
  `.execute(executor)
  return result.rows.map(toEntry)
}

function toEntry(row: SagaLogRow): SagaLogEntry {
  if (!isStepName(row.step)) {
    throw new Error(
      `the saga log holds step "${row.step}", which is not one of the seven named steps. A log ` +
        'that can hold a step nobody declared is a log nobody can read back.',
    )
  }
  return {
    sagaId: row.saga_id,
    sequence: Number.parseInt(row.sequence, 10),
    variant: row.variant as SagaVariant,
    step: row.step,
    kind: row.kind as StepKind,
    attempt: row.attempt,
    outcome: row.outcome as SagaOutcome,
    detail: row.detail,
    recordedAt: isoUtc(row.recorded_at),
  }
}

/**
 * Quantas vezes este passo JÁ FALHOU nesta saga.
 *
 * É daqui que sai o número da tentativa seguinte no consumidor coreografado, e
 * é por isso que ele é lido do BANCO e não de um contador em memória: uma
 * mensagem recusada volta para a fila e pode ser reentregue a outro processo,
 * e um contador local começaria do zero lá. O efeito seria uma compensação que
 * nunca desiste.
 */
export async function countStepFailures(
  executor: SqlExecutor,
  sagaId: string,
  step: StepName,
): Promise<number> {
  const result = await sql<{ total: string }>`
    SELECT count(*)::text AS total
      FROM saga_log
     WHERE saga_id = ${sagaId} AND step = ${step} AND outcome = 'failed'
  `.execute(executor)
  return Number.parseInt(result.rows[0]?.total ?? '0', 10)
}

/** Os passos que terminaram com `completed` nesta base, na ordem em que terminaram. */
export function completedSteps(entries: readonly SagaLogEntry[]): readonly StepName[] {
  return entries.filter((entry) => entry.outcome === 'completed').map((entry) => entry.step)
}

/**
 * A saga foi CONCLUÍDA?
 *
 * Só o mediador escreve `concluded`: ele é o único que sabe que acabou. Na
 * coreografia ninguém sabe — e é por isso que, lá, a conclusão é lida do
 * ESTADO (a prescrição está `fulfilled` ou `unfulfilled`) e não do log. Essa
 * assimetria é um achado da fase, não um buraco: um log central na coreografia
 * exigiria um componente que soubesse quando a saga começa e quando ela acaba,
 * e esse componente seria um orquestrador com outro nome.
 */
export function conclusionOf(entries: readonly SagaLogEntry[]): SagaConclusion | null {
  const concluded = entries.find((entry) => entry.outcome === 'concluded')
  if (concluded === undefined) return null
  const detail = concluded.detail
  if (detail === 'fulfilled' || detail === 'compensated') return detail
  throw new Error(`the saga log concluded with detail "${String(detail)}", which names no outcome`)
}

/** Os passos que registraram `compensation_failed`. Vazio é o caso normal. */
export function failedCompensations(entries: readonly SagaLogEntry[]): readonly StepName[] {
  return entries
    .filter((entry) => entry.outcome === 'compensation_failed')
    .map((entry) => entry.step)
}
