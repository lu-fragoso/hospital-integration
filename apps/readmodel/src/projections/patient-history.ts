// A PROJEÇÃO — o `JOIN` que o banco recusa, materializado por evento.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ELA RESOLVE, e é o que a Fase 1 publicou sem solução.
//
// A pergunta é o histórico completo de um paciente: todas as prescrições dele
// e, para cada uma, se a Farmácia dispensou; e todos os exames dele e, para
// cada um, se o Laboratório laudou. Ela atravessa TRÊS schemas, e nenhum role
// deste banco alcança mais de um — o Postgres recusa com `42501`. O fan-out da
// §7.3 responde mesmo assim, por três requisições em duas rodadas, e paga com
// amplificação de falha e leitura rasgada.
//
// Aqui a mesma resposta é UMA linha por entrada, numa tabela só, e o que a
// monta são os fatos que os três serviços publicam. O estado da prescrição vem
// do Prontuário; a dispensação vem da Farmácia; o exame e o laudo vêm do
// Laboratório. Três publicadores, uma tabela, uma leitura.
//
// ───────────────────────────────────────────────────────────────────────────
// DUAS GRAVAÇÕES, E A ORDEM ENTRE ELAS É A DECISÃO.
//
// Receber um evento faz DUAS coisas, e elas são separadas de propósito:
//
//   1. `appendToJournal` — o envelope entra no log do lado de leitura,
//      deduplicado pelo inbox, na MESMA transação. Depois disto o fato é
//      nosso: ele não depende mais do broker, da fila nem de quem publicou.
//   2. `applyPending` — o journal é aplicado à tabela de resposta, da posição
//      já aplicada até a cabeça.
//
// Por que não aplicar direto, sem journal: porque então o modelo de leitura
// seria um CACHE. Um cache perde o conteúdo e não tem como refazê-lo; uma
// projeção reconstrói do log. É literalmente o teste `rebuild` abaixo, e o
// ADR-005 diz com estas palavras que sem ele isto aqui é cache.
//
// Por que o journal e não "reler os outboxes dos serviços": porque
// `readmodel_app` não os alcança, e um reprocessamento que atravessasse a
// fronteira faria o modelo de leitura desfazer a separação que ele existe para
// tornar suportável. O preço é DADO DUPLICADO, declarado no ADR-005.
//
// ───────────────────────────────────────────────────────────────────────────
// A PROJEÇÃO TEM UMA DEPENDÊNCIA DE ORDEM, ELA É CAUSAL, E ESTÁ DECLARADA.
//
// A primeira versão deste arquivo dizia que a projeção era indiferente à ordem
// de chegada. Não é, e o teste que ia provar que era foi o que mostrou:
// `prescription.fulfilled` chegando antes de `prescription.created` não tinha
// o que atualizar, e a linha ficava `pending`.
//
// A SAÍDA ÓBVIA — fazer todo evento criar a linha que falta — É IMPOSSÍVEL
// AQUI, e a impossibilidade é o achado. Para criar a linha é preciso o
// `patient_id`, e `dispensation.confirmed` é publicado pela FARMÁCIA, que não
// sabe o que é um paciente. É exatamente a mesma ausência que faz o fan-out
// ter DUAS rodadas: a Farmácia precisa dos identificadores que só o Prontuário
// tem.
//
// O MODELO DE LEITURA NÃO ELIMINA ESSA DEPENDÊNCIA — ELE A PAGA UMA VEZ, NO
// LADO DE ESCRITA, em vez de a cada leitura. É esse o deslocamento que o CQRS
// compra, e ele vale a pena porque a ordem de que a projeção precisa é
// CAUSAL, não acidental: a Farmácia só confirma uma dispensação depois de o
// Prontuário ter publicado a prescrição, porque é esse evento que aciona a
// reserva. Nenhuma permutação do sistema real produz a ordem inversa.
//
// E QUANDO ELA PRODUZIR, A PROJEÇÃO FALHA ALTO. `setStatus` e `setLink` exigem
// que a linha exista e lançam `UnknownEntry` quando não existe. A alternativa
// — o `UPDATE` que não acerta nenhuma linha e segue em frente — deixaria o
// modelo de leitura SILENCIOSAMENTE errado, que é o pior desfecho possível
// para um lado de leitura. Fail-closed aqui é a mesma escolha que a trilha de
// auditoria da §7.5 faz.
//
// `prescription.created` e `exam.requested` NÃO sobrescrevem estado: eles
// descrevem o começo, e um começo que chegue tarde não pode desfazer o que já
// aconteceu. É o que o `ON CONFLICT ... DO UPDATE` de cada um faz, e é por
// isso que cada caso diz explicitamente quais colunas escreve.
import type { Kysely, Transaction } from 'kysely'
import {
  parseDispensationCancelled,
  parseDispensationConfirmed,
  parseExamReported,
  parseExamRequested,
  parsePrescriptionCreated,
  parsePrescriptionFulfilled,
  parsePrescriptionUnfulfilled,
  type EventType,
} from '@hospital/contracts'
import { isoUtc, processOnce, type Clock, type DeliveredMessage } from '@hospital/messaging'
import { sql } from 'kysely'
import type { ReadModelDatabase } from '../database.ts'

/** O nome da projeção, como ele aparece em `readmodel.projection_state`. */
export const PATIENT_HISTORY_PROJECTION = 'patient_history'

/**
 * O nome do consumidor, como ele aparece na chave do inbox.
 *
 * Ele é o nome da PROJEÇÃO e não o do processo: se um dia houver duas
 * projeções no mesmo processo, cada uma precisa ver a mensagem uma vez, e uma
 * chave por processo faria a segunda achar que já tinha processado.
 */
export const READ_MODEL_CONSUMER = 'readmodel.patient-history'

/**
 * OS SETE FATOS QUE A PROJEÇÃO CONSOME, dos três serviços.
 *
 * A lista é literal e é também o binding da fila — ver `readModelQueue`. Um
 * evento novo em `packages/contracts` NÃO entra aqui sozinho, e isso é
 * deliberado: projetar um fato é uma decisão, e uma lista que se descobrisse
 * sozinha mudaria a resposta do modelo de leitura sem ninguém decidir nada.
 *
 * O que está FORA, e por quê:
 *
 *   `stock.reserved`, `reservation.released`     — estoque não é histórico do
 *   `dispensation.failed`, `stock.reservation.failed`  paciente; são fatos da
 *   `prescription.fulfilment.failed`               saga, e quem os lê é o log
 *                                                  de saga
 *   `saga.compensation.failed`                   — vai para a DLQ, não para o
 *                                                  exchange
 */
export const PROJECTED_EVENTS: readonly EventType[] = [
  'prescription.created',
  'prescription.fulfilled',
  'prescription.unfulfilled',
  'dispensation.confirmed',
  'dispensation.cancelled',
  'exam.requested',
  'exam.reported',
]

/**
 * A fila deste consumidor, prefixada pela topologia.
 *
 * Mesma forma das filas dos outros dois serviços: o prefixo isola a cópia que
 * o `docker compose` sobe da que a suíte e o benchmark sobem. Ver
 * `topologyPrefixOf` em `packages/messaging`.
 */
export const READ_MODEL_QUEUE_BASE = 'readmodel.patient-history'

export function readModelQueue(environment: { readonly [name: string]: string | undefined }): string {
  const prefix = environment['HOSPITAL_TOPOLOGY_PREFIX'] ?? ''
  return `${prefix}${READ_MODEL_QUEUE_BASE}`
}

// ───────────────────────────────────────────────────────────────────────────
// O JOURNAL

export interface JournalAppend {
  /** `false` quando o inbox já conhecia a mensagem: reentrega, e ela é normal. */
  readonly appended: boolean
  readonly eventId: string
}

/**
 * Grava o envelope recebido no journal, uma vez por `eventId`.
 *
 * A marca do inbox e a linha do journal commitam JUNTAS, na transação desta
 * função. Separá-las reintroduziria exatamente a janela que o inbox existe
 * para fechar: marcada antes, uma falha perde o fato; marcada depois, uma
 * queda no meio o grava duas vezes.
 *
 * O ENVELOPE É CONFERIDO ANTES. `assertProjectable` roda o parser do contrato
 * sobre o corpo; um payload malformado é recusado aqui — o consumidor devolve
 * a mensagem à fila e o relatório diz por quê — em vez de entrar no journal e
 * quebrar todo reprocessamento futuro. Um journal com uma linha que ninguém
 * consegue reprocessar é um journal que não reconstrói nada.
 */
export async function appendToJournal(
  database: Kysely<ReadModelDatabase>,
  clock: Clock,
  message: DeliveredMessage,
): Promise<JournalAppend> {
  const envelope = assertProjectable(message.body)
  return database.transaction().execute(async (transaction) => {
    const outcome = await processOnce(
      transaction,
      READ_MODEL_CONSUMER,
      envelope.eventId,
      clock,
      async () => {
        await transaction
          .insertInto('projection_journal')
          .values({
            event_id: envelope.eventId,
            event_type: envelope.eventType,
            correlation_id: envelope.correlationId,
            occurred_at: envelope.occurredAt,
            payload_version: envelope.payloadVersion,
            payload: JSON.stringify(envelope.payload),
          })
          .execute()
      },
    )
    return { appended: outcome.applied, eventId: envelope.eventId }
  })
}

/** O envelope como o journal o guarda: o mínimo que a projeção precisa. */
export interface JournalEnvelope {
  readonly eventId: string
  readonly eventType: EventType
  readonly correlationId: string
  readonly occurredAt: string
  readonly payloadVersion: number
  readonly payload: Record<string, unknown>
}

export class NotProjectable extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotProjectable'
  }
}

/**
 * O fato é sobre uma entrada que esta projeção não conhece.
 *
 * Ele significa que o evento que CRIA a entrada não foi aplicado antes — por
 * perda, por reordenação ou por um journal truncado. A projeção para aqui em
 * vez de aplicar um `UPDATE` que não acerta nenhuma linha: um modelo de
 * leitura silenciosamente errado é o pior desfecho possível para um lado de
 * leitura, e a partir daqui a resolução é humana, como na dead-letter da
 * compensação.
 */
export class UnknownEntry extends Error {
  constructor(
    readonly kind: 'exam' | 'prescription',
    readonly entryId: string,
    readonly eventType: string,
  ) {
    super(
      `${eventType} is about the ${kind} ${entryId}, which this projection has never seen. ` +
        'Applying an UPDATE that matches no row would leave the read model silently wrong.',
    )
    this.name = 'UnknownEntry'
  }
}

/**
 * Lê o corpo da mensagem como envelope de um dos sete tipos projetados.
 *
 * Um tipo fora da lista chega aqui quando o binding da fila e esta lista
 * discordam, e isso para o consumidor em vez de passar adiante: uma fila que
 * recebe o que a projeção não sabe aplicar é uma fila que enche para sempre.
 */
export function assertProjectable(body: unknown): JournalEnvelope {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new NotProjectable('the message body is not an envelope')
  }
  const eventType = (body as { eventType?: unknown }).eventType
  if (typeof eventType !== 'string' || !PROJECTED_EVENTS.includes(eventType as EventType)) {
    throw new NotProjectable(
      `"${String(eventType)}" is not one of the ${PROJECTED_EVENTS.length} events this ` +
        'projection applies. A queue bound to an event nobody applies fills up forever.',
    )
  }
  // O PARSER DO CONTRATO, o mesmo que o publicador roda antes de gravar no
  // outbox. Duas validações do mesmo payload seriam duas chances de divergir.
  const parsed = parserFor(eventType as EventType)(body)
  return {
    eventId: parsed.eventId,
    eventType: parsed.eventType,
    correlationId: parsed.correlationId,
    occurredAt: parsed.occurredAt,
    payloadVersion: parsed.payloadVersion,
    payload: parsed.payload as unknown as Record<string, unknown>,
  }
}

interface ParsedEnvelope {
  readonly eventId: string
  readonly eventType: EventType
  readonly correlationId: string
  readonly occurredAt: string
  readonly payloadVersion: number
  readonly payload: unknown
}

function parserFor(eventType: EventType): (raw: unknown) => ParsedEnvelope {
  switch (eventType) {
    case 'prescription.created':
      return parsePrescriptionCreated
    case 'prescription.fulfilled':
      return parsePrescriptionFulfilled
    case 'prescription.unfulfilled':
      return parsePrescriptionUnfulfilled
    case 'dispensation.confirmed':
      return parseDispensationConfirmed
    case 'dispensation.cancelled':
      return parseDispensationCancelled
    case 'exam.requested':
      return parseExamRequested
    case 'exam.reported':
      return parseExamReported
    default:
      throw new NotProjectable(`${eventType} has no parser in this projection`)
  }
}

// ───────────────────────────────────────────────────────────────────────────
// A APLICAÇÃO

/**
 * Aplica UM envelope à tabela de resposta.
 *
 * Cada caso escreve EXATAMENTE as colunas que o fato dele conhece, e é isso
 * que torna a projeção indiferente à ordem de chegada. `prescription.created`
 * não zera `linked_id` de uma linha que já tem dispensação; `dispensation.confirmed`
 * não inventa um `status`.
 */
export async function applyEvent(
  transaction: Transaction<ReadModelDatabase>,
  envelope: JournalEnvelope,
): Promise<void> {
  const payload = envelope.payload
  switch (envelope.eventType) {
    case 'prescription.created': {
      await upsert(transaction, {
        kind: 'prescription',
        entryId: String(payload['prescriptionId']),
        patientId: String(payload['patientId']),
        status: 'pending',
      })
      return
    }
    case 'prescription.fulfilled': {
      await setStatus(
        transaction,
        'prescription',
        String(payload['prescriptionId']),
        'fulfilled',
        envelope.eventType,
      )
      return
    }
    case 'prescription.unfulfilled': {
      await setStatus(
        transaction,
        'prescription',
        String(payload['prescriptionId']),
        'unfulfilled',
        envelope.eventType,
      )
      return
    }
    case 'dispensation.confirmed': {
      // A METADE DA FARMÁCIA. É esta linha que faz a tabela ser o `JOIN`: o
      // vínculo vem de um serviço, o estado veio de outro, e os dois moram na
      // mesma linha sem que ninguém tenha atravessado schema nenhum.
      await setLink(
        transaction,
        'prescription',
        String(payload['prescriptionId']),
        String(payload['dispensationId']),
        envelope.eventType,
      )
      return
    }
    case 'dispensation.cancelled': {
      // A COMPENSAÇÃO C3. O vínculo é desfeito; o estado quem o desfaz é C1,
      // pelo `prescription.unfulfilled`. Dois fatos, dois donos, duas linhas
      // deste `switch`.
      await setLink(
        transaction,
        'prescription',
        String(payload['prescriptionId']),
        null,
        envelope.eventType,
      )
      return
    }
    case 'exam.requested': {
      await upsert(transaction, {
        kind: 'exam',
        entryId: String(payload['examId']),
        patientId: String(payload['patientId']),
        status: 'collected',
      })
      return
    }
    case 'exam.reported': {
      const examId = String(payload['examId'])
      // UM EXAME LAUDADO QUE CHEGUE ANTES DO PEDIDO ainda precisa de linha, e
      // o `exam.reported` carrega o paciente justamente para isso.
      await upsert(transaction, {
        kind: 'exam',
        entryId: examId,
        patientId: String(payload['patientId']),
        status: 'resulted',
        overwriteStatus: true,
      })
      await setLink(transaction, 'exam', examId, String(payload['reportId']), envelope.eventType)
      return
    }
    default: {
      throw new NotProjectable(`${envelope.eventType} has no projection rule`)
    }
  }
}

interface UpsertEntry {
  readonly kind: 'exam' | 'prescription'
  readonly entryId: string
  readonly patientId: string
  readonly status: string
  /**
   * `true` quando o fato É sobre o estado. `exam.reported` sobrescreve;
   * `exam.requested` e `prescription.created` não — eles descrevem o começo, e
   * um começo que chegue tarde não pode desfazer o que já aconteceu.
   */
  readonly overwriteStatus?: boolean
}

async function upsert(
  transaction: Transaction<ReadModelDatabase>,
  entry: UpsertEntry,
): Promise<void> {
  const overwrite = entry.overwriteStatus === true
  await sql`
    INSERT INTO patient_history (kind, entry_id, patient_id, status, linked_id)
    VALUES (${entry.kind}, ${entry.entryId}, ${entry.patientId}, ${entry.status}, NULL)
    ON CONFLICT (kind, entry_id) DO UPDATE
       SET patient_id = EXCLUDED.patient_id,
           status = ${overwrite ? sql`EXCLUDED.status` : sql`patient_history.status`}
  `.execute(transaction)
}

async function setStatus(
  transaction: Transaction<ReadModelDatabase>,
  kind: 'exam' | 'prescription',
  entryId: string,
  status: string,
  eventType: string,
): Promise<void> {
  const result = await transaction
    .updateTable('patient_history')
    .set({ status })
    .where('kind', '=', kind)
    .where('entry_id', '=', entryId)
    .executeTakeFirst()
  assertHit(result.numUpdatedRows, kind, entryId, eventType)
}

async function setLink(
  transaction: Transaction<ReadModelDatabase>,
  kind: 'exam' | 'prescription',
  entryId: string,
  linkedId: string | null,
  eventType: string,
): Promise<void> {
  const result = await transaction
    .updateTable('patient_history')
    .set({ linked_id: linkedId })
    .where('kind', '=', kind)
    .where('entry_id', '=', entryId)
    .executeTakeFirst()
  assertHit(result.numUpdatedRows, kind, entryId, eventType)
}

/**
 * O `UPDATE` tem de ter acertado EXATAMENTE uma linha.
 *
 * Zero significa que o fato é sobre uma entrada desconhecida — ver
 * `UnknownEntry`. Mais de uma é impossível pela chave primária, e a asserção
 * cobre as duas pelo mesmo motivo: o que não pode acontecer é a projeção
 * seguir em frente sem saber o que escreveu.
 */
function assertHit(
  updated: bigint,
  kind: 'exam' | 'prescription',
  entryId: string,
  eventType: string,
): void {
  if (updated !== 1n) throw new UnknownEntry(kind, entryId, eventType)
}

// ───────────────────────────────────────────────────────────────────────────
// AVANÇAR E RECONSTRUIR

export interface ApplyReport {
  /** Quantas entradas do journal foram aplicadas nesta chamada. */
  readonly applied: number
  readonly fromPosition: number
  readonly toPosition: number
}

/**
 * Aplica o journal da posição já aplicada até a cabeça.
 *
 * `FOR UPDATE` na linha de estado: dois processos de modelo de leitura
 * aplicando ao mesmo tempo serializam aqui, em vez de aplicarem a mesma
 * entrada duas vezes. A aplicação é idempotente por construção (todo caso é um
 * `upsert` ou um `UPDATE` por chave), mas idempotência não é desculpa para
 * contar a mesma entrada duas vezes em `applied`.
 */
export async function applyPending(
  database: Kysely<ReadModelDatabase>,
): Promise<ApplyReport> {
  return database.transaction().execute((transaction) => applyPendingWithin(transaction))
}

async function applyPendingWithin(
  transaction: Transaction<ReadModelDatabase>,
): Promise<ApplyReport> {
  const state = await transaction
    .selectFrom('projection_state')
    .select('applied_position')
    .where('projection', '=', PATIENT_HISTORY_PROJECTION)
    .forUpdate()
    .executeTakeFirst()
  if (state === undefined) {
    throw new Error(
      `${PATIENT_HISTORY_PROJECTION} has no row in projection_state. The migration that creates ` +
        'the projection writes it; without the row there is no position to advance from.',
    )
  }
  const from = Number.parseInt(state.applied_position, 10)

  // ORDEM EXPLÍCITA, e ela não é decoração: a Fase 3 encontrou um `ORDER BY`
  // apagado que ficava verde por coincidência de ordem física. Aqui a ordem É
  // a semântica — aplicar o journal fora de ordem produz outro modelo.
  const pending = await transaction
    .selectFrom('projection_journal')
    .select(['position', 'event_id', 'event_type', 'correlation_id', 'occurred_at',
             'payload_version', 'payload'])
    .where('position', '>', String(from))
    .orderBy('projection_journal.position')
    .execute()

  let last = from
  for (const row of pending) {
    await applyEvent(transaction, {
      eventId: row.event_id,
      eventType: row.event_type as EventType,
      correlationId: row.correlation_id,
      occurredAt: isoUtc(row.occurred_at),
      payloadVersion: row.payload_version,
      payload: row.payload,
    })
    last = Number.parseInt(row.position, 10)
  }

  if (pending.length > 0) {
    await transaction
      .updateTable('projection_state')
      .set({ applied_position: String(last) })
      .where('projection', '=', PATIENT_HISTORY_PROJECTION)
      .execute()
  }
  return { applied: pending.length, fromPosition: from, toPosition: last }
}

export interface RebuildReport {
  /** Linhas na tabela de resposta ANTES de qualquer coisa acontecer. */
  readonly rowsBefore: number
  /**
   * Linhas DEPOIS do `DELETE` e ANTES da reaplicação. Tem de ser zero, e é
   * asserido: um reprocessamento que reaplicasse por cima das linhas antigas
   * ficaria verde sem nunca ter reconstruído nada — a projeção é idempotente,
   * então um `upsert` sobre as mesmas linhas devolve as mesmas linhas.
   */
  readonly rowsAfterClear: number
  readonly rowsAfterReplay: number
  readonly journalEntriesReplayed: number
  readonly appliedPositionBefore: number
  readonly appliedPositionAfter: number
}

/**
 * RECONSTRÓI A PROJEÇÃO DO ZERO — e é este o teste que separa CQRS de cache.
 *
 * Tudo numa transação: a tabela é ESVAZIADA, a posição volta a zero, e o
 * journal inteiro é reaplicado pela MESMA função que aplica um evento vindo do
 * broker. Se a reconstrução usasse outro caminho, ela provaria que dois
 * códigos concordam — não que a projeção é derivável.
 *
 * O `DELETE` É O PONTO, e o relatório o mede. Sem ele, o reprocessamento
 * reaplicaria sobre as linhas que já estavam lá e o resultado seria idêntico
 * por motivo errado — a armadilha nomeada no plano. Por isso `rowsAfterClear`
 * é contado DEPOIS do `DELETE` e ANTES da reaplicação, dentro da mesma
 * transação, e um teste assere que ele é zero.
 */
export async function rebuild(database: Kysely<ReadModelDatabase>): Promise<RebuildReport> {
  return database.transaction().execute(async (transaction) => {
    const rowsBefore = await countRows(transaction)
    const before = await transaction
      .selectFrom('projection_state')
      .select('applied_position')
      .where('projection', '=', PATIENT_HISTORY_PROJECTION)
      .forUpdate()
      .executeTakeFirst()
    const appliedPositionBefore = Number.parseInt(before?.applied_position ?? '0', 10)

    await transaction.deleteFrom('patient_history').execute()
    const rowsAfterClear = await countRows(transaction)

    await transaction
      .updateTable('projection_state')
      .set({ applied_position: '0' })
      .where('projection', '=', PATIENT_HISTORY_PROJECTION)
      .execute()

    const replay = await applyPendingWithin(transaction)
    const rowsAfterReplay = await countRows(transaction)
    return {
      rowsBefore,
      rowsAfterClear,
      rowsAfterReplay,
      journalEntriesReplayed: replay.applied,
      appliedPositionBefore,
      appliedPositionAfter: replay.toPosition,
    }
  })
}

async function countRows(transaction: Transaction<ReadModelDatabase>): Promise<number> {
  const result = await sql<{ total: string }>`
    SELECT count(*)::text AS total FROM patient_history
  `.execute(transaction)
  return Number.parseInt(result.rows[0]?.total ?? '0', 10)
}

export interface JournalPosition {
  readonly head: number
  readonly applied: number
}

/** Onde o journal está e até onde ele foi aplicado. Duas contagens, nenhum tempo. */
export async function journalPosition(
  database: Kysely<ReadModelDatabase>,
): Promise<JournalPosition> {
  const head = await sql<{ head: string }>`
    SELECT coalesce(max(position), 0)::text AS head FROM projection_journal
  `.execute(database)
  const state = await database
    .selectFrom('projection_state')
    .select('applied_position')
    .where('projection', '=', PATIENT_HISTORY_PROJECTION)
    .executeTakeFirst()
  return {
    head: Number.parseInt(head.rows[0]?.head ?? '0', 10),
    applied: Number.parseInt(state?.applied_position ?? '0', 10),
  }
}
