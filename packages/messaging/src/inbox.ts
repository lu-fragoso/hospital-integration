// O INBOX, e a deduplicação que o outbox torna obrigatória.
//
// O outbox entrega PELO MENOS UMA VEZ, por construção — ver o comentário de
// `outbox.ts`. Então todo consumidor recebe a mesma mensagem duas vezes algum
// dia, e "reservar estoque" duas vezes para a mesma prescrição é estoque
// prometido em dobro.
//
// A FORMA, e ela é o ponto inteiro: a marca de "já processei" é gravada NA
// MESMA TRANSAÇÃO do efeito. Um inbox gravado antes do efeito perde o efeito
// quando a transação falha depois dele; um inbox gravado depois reexecuta o
// efeito quando o processo morre no meio. As duas falham em silêncio. Como as
// duas gravações commitam juntas, só existem dois estados: nada aconteceu, ou
// o efeito aconteceu e está marcado.
//
// `INSERT ... ON CONFLICT DO NOTHING RETURNING` faz a reivindicação e a
// detecção em UMA ida ao banco. Um `SELECT` seguido de `INSERT` teria uma
// janela entre os dois — e sob duas entregas simultâneas a janela é onde o
// efeito acontece duas vezes.
//
// O MESMO MECANISMO SERVE A DOIS CASOS, e é por isso que `messageId` é texto
// livre:
//
//   * mensagem de broker — a chave é o `eventId` do envelope;
//   * comando gRPC — a chave é `<saga_id>:<step>`, que é literalmente o que
//     `packages/contracts/proto/pharmacy.proto` declara como chave de
//     idempotência de `ReserveStock`.
//
// Duas implementações de "já vi isto" é como uma delas deixa de ser atômica.
import { sql } from 'kysely'
import { isoUtc, type Clock } from './clock.ts'
import type { SqlExecutor } from './sql-executor.ts'

export interface InboxClaim {
  /** `true` quando ESTA chamada reivindicou a mensagem; `false` quando ela já era conhecida. */
  readonly claimed: boolean
}

/**
 * Reivindica `messageId` para `consumer`, dentro da transação do chamador.
 *
 * `consumer` faz parte da chave porque dois consumidores do mesmo serviço
 * precisam cada um ver a mensagem uma vez; com a chave só no id, o segundo a
 * chegar acharia que já tinha processado e o efeito dele nunca aconteceria.
 */
export async function claimMessage(
  executor: SqlExecutor,
  consumer: string,
  messageId: string,
  clock: Clock,
): Promise<InboxClaim> {
  if (consumer.trim().length === 0 || messageId.trim().length === 0) {
    throw new Error('an inbox claim needs both a consumer and a message id')
  }
  const result = await sql<{ message_id: string }>`
    INSERT INTO inbox (consumer, message_id, received_at)
    VALUES (${consumer}, ${messageId}, ${isoUtc(clock.now())}::timestamptz)
    ON CONFLICT (consumer, message_id) DO NOTHING
    RETURNING message_id
  `.execute(executor)
  return { claimed: result.rows.length === 1 }
}

export interface OnceResult<T> {
  readonly applied: boolean
  /** O que o efeito devolveu, ou `null` quando ele não foi executado. */
  readonly value: T | null
}

/**
 * Executa `effect` no máximo uma vez por `(consumer, messageId)`.
 *
 * NÃO abre transação. Recebe a do chamador, porque é a transação do chamador
 * que carrega o efeito — e o inbox só vale alguma coisa se a marca e o efeito
 * forem a mesma gravação.
 */
export async function processOnce<T>(
  executor: SqlExecutor,
  consumer: string,
  messageId: string,
  clock: Clock,
  effect: () => Promise<T>,
): Promise<OnceResult<T>> {
  const claim = await claimMessage(executor, consumer, messageId, clock)
  if (!claim.claimed) return { applied: false, value: null }
  return { applied: true, value: await effect() }
}

/** Quantas mensagens um consumidor já marcou. Usado por teste e pelo relatório do pump. */
export async function countProcessed(executor: SqlExecutor, consumer: string): Promise<number> {
  const result = await sql<{ total: string }>`
    SELECT count(*)::text AS total FROM inbox WHERE consumer = ${consumer}
  `.execute(executor)
  return Number.parseInt(result.rows[0]?.total ?? '0', 10)
}
