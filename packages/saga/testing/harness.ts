// A BANCADA DOS CENÁRIOS DE SAGA.
//
// Tudo aqui lê do POSTGRES DE VERDADE e fala com os TRÊS PROCESSOS por HTTP.
// Não há repositório falso, não há barramento em processo e não há atalho
// para dentro do serviço: a decisão D4 do plano proíbe nominalmente que um
// teste de compensação passe por um adaptador em processo, e
// `.dependency-cruiser.js` tem a regra que o impede.
//
// NENHUM `sleep`. O que move mensagem é `POST /internal/messaging/pump`,
// chamado explicitamente, e o laço para por EXAUSTÃO — quando os três
// processos dizem que não têm mais o que fazer.
//
// A LEITURA DO LOG DE SAGA É ONDE A COMPARAÇÃO APARECE. Na orquestração, UMA
// conexão, como `saga_app`, traz o log inteiro. Na coreografia são DUAS, com
// dois roles, e o resultado é a UNIÃO de dois fragmentos que nenhum role
// alcança ao mesmo tempo — pela mesma recusa `42501` da §7.3. Essas duas
// funções são a superfície que `benchmark/saga-debuggability/` vai medir.
import { connectAs, type Environment } from '@hospital/persistence'
import type { SagaLogEntry } from '../log/saga-log.ts'
import type { FaultPlanEntry } from '../fault-injection/plan.ts'
import type { StartedSagaServices } from './services.ts'

export interface JsonOutcome {
  readonly status: number
  readonly body: unknown
}

export async function call(
  method: string,
  url: string,
  body?: unknown,
): Promise<JsonOutcome> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text.length === 0 ? null : (JSON.parse(text) as unknown) }
}

interface PumpBody {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly deadLettered: readonly string[]
}

export interface SettleReport {
  readonly drives: number
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly deadLettered: readonly string[]
}

/**
 * Bombeia os três até nenhum ter trabalho. Termina por exaustão, nunca por
 * espera.
 *
 * O teto de acionamentos existe pela mesma razão do teto de rodadas do pump: um
 * ciclo tem de virar erro em vez de processo travado. Ele é generoso porque uma
 * saga que falha em S4 e compensa inteira move, numa corrida só, quatro passos
 * para a frente, três tentativas da recusa e três compensações.
 */
export async function settle(
  services: StartedSagaServices,
  maximumDrives = 24,
): Promise<SettleReport> {
  const published: string[] = []
  const handled: string[] = []
  const failed: { messageId: string; reason: string }[] = []
  const deadLettered: string[] = []
  const endpoints = [
    services.ehr.baseUrl,
    services.pharmacy.baseUrl,
    services.orchestrator.baseUrl,
  ]
  for (let drive = 1; drive <= maximumDrives; drive += 1) {
    let moved = 0
    for (const baseUrl of endpoints) {
      const result = await call('POST', `${baseUrl}/internal/messaging/pump`)
      if (result.status !== 200) {
        throw new Error(`${baseUrl} answered ${result.status} to a pump drive`)
      }
      const report = result.body as PumpBody
      published.push(...report.published)
      handled.push(...report.handled)
      failed.push(...report.failed)
      deadLettered.push(...report.deadLettered)
      moved +=
        report.published.length +
        report.handled.length +
        report.failed.length +
        report.deadLettered.length
    }
    if (moved === 0) return { drives: drive, published, handled, failed, deadLettered }
  }
  throw new Error(`the three processes never settled after ${maximumDrives} drives`)
}

export async function registerFaultPlan(
  baseUrl: string,
  entries: readonly FaultPlanEntry[],
): Promise<{ readonly enabled: boolean; readonly registered: number }> {
  const result = await call('POST', `${baseUrl}/internal/fault-plan`, entries)
  if (result.status !== 200) {
    throw new Error(`${baseUrl} refused the fault plan with ${result.status}`)
  }
  return result.body as { enabled: boolean; registered: number }
}

export async function clearFaultPlans(services: StartedSagaServices): Promise<void> {
  for (const baseUrl of [services.ehr.baseUrl, services.pharmacy.baseUrl]) {
    await call('DELETE', `${baseUrl}/internal/fault-plan`)
  }
}

interface LogRow {
  readonly saga_id: string
  readonly sequence_number: string
  readonly variant: string
  readonly step: string
  readonly kind: string
  readonly attempt: number
  readonly outcome: string
  readonly detail: string | null
  readonly recorded_at: Date
}

/**
 * O APELIDO NÃO SE CHAMA `sequence`, E O `ORDER BY` É QUALIFICADO.
 *
 * A primeira versão desta leitura escrevia `sequence::text AS sequence` e
 * ordenava por `sequence`, e o defeito que a Fase 1 pagou uma rodada para
 * encontrar voltou inteiro: o Postgres resolve `ORDER BY` contra os APELIDOS
 * DE SAÍDA antes de olhar as colunas da tabela, então a ordenação virou
 * TEXTUAL — `'10'` antes de `'2'`. Enquanto o log tinha menos de dez linhas
 * tudo parecia certo; a suíte inteira, com outro arquivo tendo escrito antes,
 * cruzou a dezena e a ordem dos passos saiu rotacionada.
 *
 * O apelido mudou de nome E o `ORDER BY` foi qualificado, de modo que nenhum
 * apelido futuro consiga sequestrá-lo de novo.
 */
const LOG_COLUMNS =
  'saga_id, sequence::text AS sequence_number, variant, step, kind, attempt, outcome, detail, ' +
  'recorded_at'

async function fragment(
  role: 'ehr_app' | 'pharmacy_app' | 'saga_app',
  schema: string,
  environment: Environment,
  sagaId: string,
): Promise<readonly SagaLogEntry[]> {
  const client = await connectAs(role, environment)
  try {
    const result = await client.query<LogRow>(
      `SELECT ${LOG_COLUMNS} FROM ${schema}.saga_log WHERE saga_id = $1
        ORDER BY ${schema}.saga_log.sequence`,
      [sagaId],
    )
    return result.rows.map((row) => ({
      sagaId: row.saga_id,
      sequence: Number.parseInt(row.sequence_number, 10),
      variant: row.variant as SagaLogEntry['variant'],
      step: row.step as SagaLogEntry['step'],
      kind: row.kind as SagaLogEntry['kind'],
      attempt: row.attempt,
      outcome: row.outcome as SagaLogEntry['outcome'],
      detail: row.detail,
      recordedAt: row.recorded_at.toISOString(),
    }))
  } finally {
    await client.end()
  }
}

/** O log de uma saga ORQUESTRADA: uma conexão, um role, um lugar. */
export async function orchestratedLog(
  environment: Environment,
  sagaId: string,
): Promise<readonly SagaLogEntry[]> {
  return fragment('saga_app', 'saga', environment, sagaId)
}

export interface ChoreographedLog {
  /** A união dos dois fragmentos. */
  readonly entries: readonly SagaLogEntry[]
  /** Quantas conexões foram precisas. É dois, e é esse o custo que a §7.2 mede. */
  readonly connections: number
  readonly ehr: readonly SagaLogEntry[]
  readonly pharmacy: readonly SagaLogEntry[]
}

/**
 * O log de uma saga COREOGRAFADA: dois fragmentos, dois roles, duas conexões.
 *
 * A união é montada AQUI, por quem está depurando — não existe lugar no
 * sistema onde ela exista. É a diferença que a §7.2 pede para contar, e ela
 * cai da arquitetura em vez de ter sido desenhada para a medição.
 */
export async function choreographedLog(
  environment: Environment,
  sagaId: string,
): Promise<ChoreographedLog> {
  const ehr = await fragment('ehr_app', 'ehr', environment, sagaId)
  const pharmacy = await fragment('pharmacy_app', 'pharmacy', environment, sagaId)
  return { entries: [...ehr, ...pharmacy], connections: 2, ehr, pharmacy }
}

export interface StockRow {
  readonly quantity: number
  readonly reserved: number
}

export async function stockOf(
  environment: Environment,
  medicationId: string,
): Promise<StockRow> {
  const client = await connectAs('pharmacy_app', environment)
  try {
    const result = await client.query<StockRow>(
      'SELECT quantity, reserved FROM pharmacy.stock_items WHERE medication_id = $1',
      [medicationId],
    )
    const row = result.rows[0]
    if (row === undefined) throw new Error(`${medicationId} is not on the shelf`)
    return row
  } finally {
    await client.end()
  }
}

export async function reservationStatusOf(
  environment: Environment,
  sagaId: string,
): Promise<string | null> {
  const client = await connectAs('pharmacy_app', environment)
  try {
    const result = await client.query<{ status: string }>(
      'SELECT status FROM pharmacy.reservations WHERE saga_id = $1',
      [sagaId],
    )
    return result.rows[0]?.status ?? null
  } finally {
    await client.end()
  }
}

export async function dispensationStatusOf(
  environment: Environment,
  sagaId: string,
): Promise<string | null> {
  const client = await connectAs('pharmacy_app', environment)
  try {
    const result = await client.query<{ status: string }>(
      'SELECT status FROM pharmacy.dispensations WHERE saga_id = $1',
      [sagaId],
    )
    return result.rows[0]?.status ?? null
  } finally {
    await client.end()
  }
}

export interface PrescriptionRow {
  readonly id: string
  readonly status: string
  readonly dispensation_id: string | null
}

export async function prescriptionOfSaga(
  environment: Environment,
  sagaId: string,
): Promise<PrescriptionRow | null> {
  const client = await connectAs('ehr_app', environment)
  try {
    const result = await client.query<PrescriptionRow>(
      'SELECT id, status, dispensation_id FROM ehr.prescriptions WHERE saga_id = $1',
      [sagaId],
    )
    return result.rows[0] ?? null
  } finally {
    await client.end()
  }
}
