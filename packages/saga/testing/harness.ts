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
import type { EventType } from '@hospital/contracts'
import type { BrokerSession } from '@hospital/messaging'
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

/**
 * O QUE UM PROCESSO MOVEU NUMA RODADA — e é esta lista que torna uma
 * permutação de consumo OBSERVÁVEL.
 *
 * Sem ela, duas ordens de acionamento diferentes produzem a mesma lista de
 * mensagens tratadas, porque a cadeia desta saga é linear: o que muda é QUANDO
 * cada uma foi tratada, não em que ordem elas foram. O teste de independência
 * de ordem precisa ver a diferença para poder afirmar que exercitou uma.
 *
 * Só entram as rodadas em que alguma coisa se moveu. Uma linha por acionamento
 * vazio encheria o pino de ruído sem acrescentar fato nenhum.
 */
export interface DriveStep {
  readonly drive: number
  readonly service: ServiceName
  readonly published: readonly string[]
  readonly handled: readonly string[]
}

export interface SettleReport {
  readonly drives: number
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly deadLettered: readonly string[]
  readonly trace: readonly DriveStep[]
}

/** Os três processos, pelo nome. Uma permutação deles é uma ORDEM DE CONSUMO. */
export type ServiceName = 'ehr' | 'pharmacy' | 'orchestrator'

export const DEFAULT_DRIVE_ORDER: readonly ServiceName[] = ['ehr', 'pharmacy', 'orchestrator']

export interface SettleOptions {
  readonly maximumDrives?: number
  /**
   * EM QUE ORDEM OS TRÊS SÃO ACIONADOS — e é por aqui que a independência de
   * ordem da coreografia é exercitada.
   *
   * `QueueConsumer.drain()` puxa por `channel.get`, então quem decide qual
   * fila é drenada antes é quem aciona o pump. Trocar a ordem dos endpoints
   * troca o INTERLEAVING das entregas sem tocar em nada do sistema — e o
   * estado final tem de ser o mesmo. A permutação é PINADA, nunca sorteada:
   * uma ordem aleatória produziria uma suíte que às vezes exercita a troca e
   * às vezes não.
   */
  readonly order?: readonly ServiceName[]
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
  options: SettleOptions = {},
): Promise<SettleReport> {
  const maximumDrives = options.maximumDrives ?? 24
  const order = options.order ?? DEFAULT_DRIVE_ORDER
  if (order.length !== DEFAULT_DRIVE_ORDER.length) {
    throw new Error(
      `a drive order must name all three processes and names ${order.length}. A permutation ` +
        'that left one out would not be a permutation: it would be a different system.',
    )
  }
  const published: string[] = []
  const handled: string[] = []
  const failed: { messageId: string; reason: string }[] = []
  const deadLettered: string[] = []
  const trace: DriveStep[] = []
  for (let drive = 1; drive <= maximumDrives; drive += 1) {
    let moved = 0
    for (const service of order) {
      const baseUrl = services[service].baseUrl
      const result = await call('POST', `${baseUrl}/internal/messaging/pump`)
      if (result.status !== 200) {
        throw new Error(`${baseUrl} answered ${result.status} to a pump drive`)
      }
      const report = result.body as PumpBody
      published.push(...report.published)
      handled.push(...report.handled)
      failed.push(...report.failed)
      deadLettered.push(...report.deadLettered)
      const movedHere =
        report.published.length +
        report.handled.length +
        report.failed.length +
        report.deadLettered.length
      if (movedHere > 0) {
        trace.push({
          drive,
          service,
          published: report.published,
          handled: report.handled,
        })
      }
      moved += movedHere
    }
    if (moved === 0) return { drives: drive, published, handled, failed, deadLettered, trace }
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

// ───────────────────────────────────────────────────────────────────────────
// O QUE UM SERVIÇO PUBLICOU, E O QUE ELE JÁ VIU.
//
// Estas quatro leituras existem para os três testes que o plano chama de
// "onde os bugs reais moram": idempotência por reentrega, independência de
// ordem e concorrência pela última unidade. Todas leem o POSTGRES DE VERDADE,
// como o resto da bancada, e cada uma pelo role do serviço dono da tabela.

export interface PublishedEvent {
  readonly eventId: string
  readonly eventType: EventType
  readonly correlationId: string
  readonly occurredAt: string
  readonly payloadVersion: number
  readonly payload: Record<string, unknown>
}

interface OutboxRow {
  readonly event_id: string
  readonly event_type: string
  readonly correlation_id: string
  readonly occurred_at: Date
  readonly payload_version: number
  readonly payload: Record<string, unknown>
}

/**
 * O que este serviço gravou no outbox para esta saga, em ordem de gravação.
 *
 * `ORDER BY` QUALIFICADO e apelido que não colide com nome de coluna, pela
 * mesma razão da leitura do log: o Postgres resolve `ORDER BY` contra os
 * apelidos de saída antes das colunas, e o defeito que a Fase 1 pagou uma
 * rodada para encontrar já voltou uma vez em código novo.
 */
export async function publishedEventsOf(
  role: 'ehr_app' | 'pharmacy_app',
  schema: 'ehr' | 'pharmacy',
  environment: Environment,
  sagaId: string,
): Promise<readonly PublishedEvent[]> {
  const client = await connectAs(role, environment)
  try {
    const result = await client.query<OutboxRow>(
      `SELECT event_id, event_type, correlation_id, occurred_at, payload_version, payload
         FROM ${schema}.outbox
        WHERE correlation_id = $1
        ORDER BY ${schema}.outbox.sequence`,
      [sagaId],
    )
    return result.rows.map((row) => ({
      eventId: row.event_id,
      eventType: row.event_type as EventType,
      correlationId: row.correlation_id,
      occurredAt: row.occurred_at.toISOString(),
      payloadVersion: row.payload_version,
      payload: row.payload,
    }))
  } finally {
    await client.end()
  }
}

/**
 * REENTREGA EXPLÍCITA: a MESMA mensagem, com o MESMO `eventId`, publicada de
 * novo no mesmo exchange.
 *
 * Não é uma simulação de reentrega — é uma reentrega. O corpo sai do outbox do
 * serviço que o gravou, byte por byte igual ao que o relay já publicou uma
 * vez, e o `messageId` do AMQP continua sendo o `eventId` do envelope, que é a
 * conferência que `readDelivery` faz do outro lado. Entrega duplicada é o
 * comportamento NORMAL de um outbox com confirmação em pelo menos uma vez, e
 * este é o caminho por onde ela acontece de verdade.
 */
export async function redeliver(
  broker: BrokerSession,
  event: PublishedEvent,
): Promise<void> {
  await broker.publisher().publish({ ...event, sequence: '0' })
}

/** As chaves que um consumidor de inbox já reivindicou. Ordenadas, para asserção literal. */
export async function inboxKeysOf(
  role: 'ehr_app' | 'pharmacy_app',
  schema: 'ehr' | 'pharmacy',
  environment: Environment,
  consumer: string,
): Promise<readonly string[]> {
  const client = await connectAs(role, environment)
  try {
    const result = await client.query<{ message_id: string }>(
      `SELECT message_id FROM ${schema}.inbox WHERE consumer = $1 ORDER BY ${schema}.inbox.message_id`,
      [consumer],
    )
    return result.rows.map((row) => row.message_id)
  } finally {
    await client.end()
  }
}

export interface InboxClaimRow {
  readonly consumer: string
  readonly messageId: string
}

/**
 * O que o inbox deste serviço já reivindicou PARA ESTA SAGA.
 *
 * A chave dos comandos de saga é `<sagaId>:<Step>` — a mesma que o
 * `pharmacy.proto` declara como chave de idempotência —, e é por isso que o
 * filtro é por prefixo. O nome do consumidor vem junto porque ele é metade da
 * chave primária: dois consumidores do mesmo serviço precisam cada um ver a
 * mensagem uma vez.
 */
export async function inboxClaimsOf(
  role: 'ehr_app' | 'pharmacy_app',
  schema: 'ehr' | 'pharmacy',
  environment: Environment,
  sagaId: string,
): Promise<readonly InboxClaimRow[]> {
  const client = await connectAs(role, environment)
  try {
    const result = await client.query<{ consumer: string; message_id: string }>(
      `SELECT consumer, message_id FROM ${schema}.inbox WHERE message_id LIKE $1
        ORDER BY ${schema}.inbox.consumer, ${schema}.inbox.message_id`,
      [`${sagaId}:%`],
    )
    return result.rows.map((row) => ({ consumer: row.consumer, messageId: row.message_id }))
  } finally {
    await client.end()
  }
}

/** Quantas receitas este paciente tem. É assim que "nada foi criado" vira número. */
export async function prescriptionCountOf(
  environment: Environment,
  patientId: string,
): Promise<number> {
  const client = await connectAs('ehr_app', environment)
  try {
    const result = await client.query<{ total: string }>(
      'SELECT count(*)::text AS total FROM ehr.prescriptions WHERE patient_id = $1',
      [patientId],
    )
    return Number.parseInt(result.rows[0]?.total ?? '0', 10)
  } finally {
    await client.end()
  }
}

/**
 * O que o BANCO responde a uma reserva maior que a prateleira.
 *
 * Devolve o SQLSTATE, como `benchmark/patient-history/` faz com a recusa de
 * `JOIN`: o código é o contrato, e o texto da mensagem muda com o idioma do
 * servidor. É o que torna "o estoque nunca fica negativo" uma afirmação sobre
 * o banco em vez de uma sobre a aplicação — a aplicação pode ter um defeito, a
 * restrição não negocia.
 */
export async function overReserve(
  environment: Environment,
  medicationId: string,
): Promise<{ readonly refused: boolean; readonly sqlstate: string | null }> {
  const client = await connectAs('pharmacy_app', environment)
  try {
    await client.query('BEGIN')
    await client.query(
      'UPDATE pharmacy.stock_items SET reserved = quantity + 1 WHERE medication_id = $1',
      [medicationId],
    )
    await client.query('ROLLBACK')
    return { refused: false, sqlstate: null }
  } catch (error) {
    await client.query('ROLLBACK')
    const code = (error as { code?: unknown }).code
    return { refused: true, sqlstate: typeof code === 'string' ? code : null }
  } finally {
    await client.end()
  }
}
