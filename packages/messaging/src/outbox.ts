// O OUTBOX TRANSACIONAL.
//
// O PROBLEMA QUE ELE RESOLVE, em uma frase: gravar o estado no banco e
// publicar o evento no broker são duas operações em dois sistemas, e não
// existe transação que cubra as duas. Quem publica antes de commitar publica
// um fato que pode não ter acontecido; quem publica depois de commitar perde o
// evento se o processo morrer entre as duas. As duas falhas são silenciosas.
//
// A resposta é gravar o evento NA MESMA TRANSAÇÃO do estado — é por isso que
// `appendToOutbox` recebe o executor do chamador e nunca abre transação
// própria — e deixar um RELAY publicar depois, lendo o que está pendente.
//
// A GARANTIA QUE ISSO DÁ, E A QUE NÃO DÁ. Dá: nenhum evento existe sem o
// estado que o originou, e nenhum estado fica sem o seu evento. Não dá:
// entrega exatamente uma vez. O relay pode publicar, o broker confirmar e o
// `UPDATE published_at` falhar — e aí o evento é publicado de novo na próxima
// passada. ENTREGA DUPLICADA É O COMPORTAMENTO NORMAL deste desenho, e é
// exatamente por isso que o inbox existe do outro lado. Um sistema que não
// assume isso é um sistema que processa o mesmo evento duas vezes no dia em
// que o processo cair no lugar errado.
//
// O TICK É EXPLÍCITO E NÃO TEM TEMPORIZADOR. Nenhum `setInterval`, nenhum
// `sleep`. Um teste que espera tempo é um teste que falha sob carga, e este
// repositório não tem teste intermitente. Em produção o tick viria de um
// agendador; nesta fase ele vem de `POST /internal/messaging/pump`, que é um
// caminho só — e um caminho só é o que impede o que o CI roda de divergir do
// que o desenvolvedor roda.
import { sql, type Kysely } from 'kysely'
import type { EventType } from '@hospital/contracts'
import { isoUtc, type Clock } from './clock.ts'
import type { SqlExecutor } from './sql-executor.ts'

export interface OutboxRecord {
  readonly eventId: string
  readonly eventType: EventType
  readonly correlationId: string
  readonly occurredAt: string
  readonly payloadVersion: number
  readonly payload: Readonly<Record<string, unknown>>
}

/**
 * Grava o evento na transação do chamador.
 *
 * Não há sobrecarga que abra transação própria, de propósito: ela seria o
 * caminho mais curto, seria usada por engano, e o outbox deixaria de ser
 * transacional sem nenhum teste ficar vermelho.
 */
export async function appendToOutbox(
  executor: SqlExecutor,
  record: OutboxRecord,
): Promise<void> {
  await sql`
    INSERT INTO outbox (event_id, event_type, correlation_id, occurred_at, payload_version, payload)
    VALUES (${record.eventId}, ${record.eventType}, ${record.correlationId},
            ${record.occurredAt}::timestamptz, ${record.payloadVersion},
            ${JSON.stringify(record.payload)}::jsonb)
  `.execute(executor)
}

export interface PendingEvent extends OutboxRecord {
  readonly sequence: string
}

interface PendingRow {
  readonly event_id: string
  readonly event_type: string
  readonly correlation_id: string
  readonly occurred_at: Date
  readonly payload_version: number
  readonly payload: Record<string, unknown>
  readonly sequence_number: string
}

/**
 * O que está pendente, EM ORDEM DE GRAVAÇÃO, travado para esta transação.
 *
 * `FOR UPDATE SKIP LOCKED` é o que permite dois processos do mesmo serviço
 * rodarem o relay sem publicarem o mesmo evento duas vezes: o segundo pula as
 * linhas que o primeiro já segura, em vez de ficar bloqueado atrás delas.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * `ORDER BY outbox.sequence` É QUALIFICADO, E A QUALIFICAÇÃO É UM CONSERTO.
 *
 * A primeira versão selecionava `sequence::text AS sequence` e ordenava por
 * `sequence`. O Postgres resolve `ORDER BY` contra os APELIDOS DE SAÍDA antes
 * de olhar as colunas da tabela, então a ordenação passou a ser sobre o TEXTO:
 * `'10'` vem antes de `'9'`. Enquanto o contador tinha um dígito, a ordem
 * estava certa; ao cruzar a dezena, dois eventos trocavam de lugar.
 *
 * Ele foi encontrado pelo artefato da §7.3, que regenerou diferente numa base
 * fria — e a consequência real é maior que um arquivo: o relay publicava
 * `dispensation.confirmed` antes de `stock.reserved`. O apelido mudou de nome
 * E a ordenação foi qualificada, de modo que nenhum apelido futuro consiga
 * sequestrá-la de novo. `outbox.spec.ts` tem a falha construída: três linhas
 * cruzando a dezena, e a ordem devolvida tem de ser numérica.
 */
export async function readPendingOutbox(
  executor: SqlExecutor,
  limit: number,
): Promise<readonly PendingEvent[]> {
  const result = await sql<PendingRow>`
    SELECT event_id, event_type, correlation_id, occurred_at, payload_version, payload,
           sequence::text AS sequence_number
      FROM outbox
     WHERE published_at IS NULL
     ORDER BY outbox.sequence
     LIMIT ${limit}
       FOR UPDATE SKIP LOCKED
  `.execute(executor)
  return result.rows.map((row) => ({
    eventId: row.event_id,
    eventType: row.event_type as EventType,
    correlationId: row.correlation_id,
    occurredAt: isoUtc(row.occurred_at),
    payloadVersion: row.payload_version,
    payload: row.payload,
    sequence: row.sequence_number,
  }))
}

/** Para onde o relay publica. Uma interface, para o teste de unidade do relay não precisar de broker — e NENHUM teste de integração usá-la. */
export interface EventPublisher {
  publish(event: PendingEvent): Promise<void>
}

export interface OutboxTick {
  /** Os `eventId` publicados nesta passada, em ordem de gravação. */
  readonly published: readonly string[]
  /** Se havia mais pendentes do que o lote: outra passada ainda tem trabalho. */
  readonly more: boolean
}

export interface RelayOptions {
  /**
   * Quantos eventos por passada. Pequeno de propósito: o lote inteiro é
   * publicado dentro de UMA transação, e uma transação longa segura linhas.
   */
  readonly batchSize?: number
}

export class OutboxRelay<DB> {
  private readonly batchSize: number

  constructor(
    private readonly database: Kysely<DB>,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    options: RelayOptions = {},
  ) {
    this.batchSize = options.batchSize ?? 32
    if (!Number.isInteger(this.batchSize) || this.batchSize < 1) {
      throw new Error(`a relay batch of ${this.batchSize} is not a batch`)
    }
  }

  /**
   * Uma passada. Publica o que está pendente e marca o que publicou.
   *
   * O QUE GARANTE QUE NENHUM EVENTO SE PERDE é a MARCA estar dentro da MESMA
   * transação que leu as linhas pendentes: uma publicação que falha derruba a
   * marca junto, e o evento continua pendente para a próxima passada.
   *
   * A ordem entre publicar e marcar, DENTRO desta transação, NÃO é o que dá
   * essa garantia — e isto está escrito porque a primeira versão do comentário
   * dizia que era. A inversão foi construída como mutação (marcar antes,
   * publicar depois) e a suíte continuou VERDE, com razão: as duas gravações
   * commitam juntas ou não commitam, então a ordem entre elas é invisível de
   * fora. O que a ordem compra é mais modesto: uma publicação que falha falha
   * antes de qualquer escrita, e a transação fica mais curta.
   *
   * O que de fato não pode mudar é a publicação sair de dentro da transação.
   * Publicar depois do `COMMIT` reintroduziria a janela que este padrão
   * existe para fechar.
   */
  async tick(): Promise<OutboxTick> {
    return this.database.transaction().execute(async (transaction) => {
      const pending = await readPendingOutbox(transaction, this.batchSize)
      const published: string[] = []
      for (const event of pending) {
        await this.publisher.publish(event)
        published.push(event.eventId)
      }
      if (published.length > 0) {
        await sql`
          UPDATE outbox SET published_at = ${isoUtc(this.clock.now())}::timestamptz
           WHERE event_id = ANY(${published})
        `.execute(transaction)
      }
      return { published, more: pending.length === this.batchSize }
    })
  }

  /**
   * Passadas até não sobrar nada. Termina por EXAUSTÃO, não por tempo: o laço
   * para quando uma passada não publica mais nada, e nunca espera.
   */
  async drain(): Promise<readonly string[]> {
    const published: string[] = []
    for (;;) {
      const tick = await this.tick()
      published.push(...tick.published)
      if (tick.published.length === 0) return published
    }
  }
}
