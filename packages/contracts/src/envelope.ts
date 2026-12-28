// O envelope de evento, comum a todos os eventos do núcleo transacional.
//
// POR QUE UM ENVELOPE E NÃO O PAYLOAD CRU. Três campos aqui existem para
// mecanismos que a Fase 1 e a Fase 2 precisam e que ninguém consegue
// acrescentar depois sem reescrever consumidor:
//
//   - `eventId` é a chave de deduplicação do inbox. Entrega duplicada é o
//     comportamento NORMAL de um broker com confirmação em pelo menos uma vez,
//     e sem um id estável no envelope a deduplicação teria de inventar um a
//     partir do conteúdo — o que falha quando dois eventos legítimos têm o
//     mesmo conteúdo.
//   - `correlationId` é o `sagaId`. É por ele que uma saga falha é
//     reconstruída, e `stepsToTrace` do benchmark da §7.2 conta exatamente
//     quantas buscas por ele são necessárias.
//   - `occurredAt` é FORNECIDO PELO CHAMADOR, nunca lido aqui. Este módulo não
//     chama relógio nenhum, e isso é verificado: `envelope.spec.ts` assere que
//     o arquivo não contém `Date.now` nem `new Date()` sem argumento. O
//     instante vem do `Clock` injetado no serviço, porque sem isso nenhum
//     teste de saga consegue pinar uma ordem.
//
// `payloadVersion` é inteiro e começa em 1. Quando um payload mudar de forma de
// um jeito que o consumidor não absorve, o número sobe e os dois convivem —
// que é a única resposta honesta para consumidores que não são implantados ao
// mesmo tempo.

/** Falha de contrato. Em inglês, como toda mensagem de erro do projeto (§2.6). */
export class ContractViolation extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractViolation'
  }
}

/**
 * ISO 8601 em UTC, com milissegundos, exatamente como o `toISOString()` do
 * Node emite. O formato é fechado de propósito: aceitar offset de fuso faria
 * dois produtores gravarem o mesmo instante de duas formas, e a comparação de
 * um log de saga passaria a depender de quem publicou.
 */
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export interface EventEnvelope<Type extends string, Payload> {
  readonly eventId: string
  readonly eventType: Type
  readonly correlationId: string
  readonly occurredAt: string
  readonly payloadVersion: number
  readonly payload: Payload
}

export function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new ContractViolation(`${field} must be a string, and ${typeof value} is not`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new ContractViolation(`${field} must not be blank`)
  }
  return trimmed
}

/**
 * Inteiro não negativo. `quantity` de uma linha de prescrição é o caso: meia
 * caixa não existe no estoque, e `-1` chegando por JSON precisa parar aqui e
 * não no `UPDATE`.
 */
export function requireNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ContractViolation(
      `${field} must be a non-negative integer, and ${JSON.stringify(value)} is not`,
    )
  }
  return value
}

export function requireTimestamp(value: unknown, field: string): string {
  const raw = requireString(value, field)
  if (!ISO_UTC.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw new ContractViolation(
      `${field} must be an ISO-8601 UTC timestamp with milliseconds (YYYY-MM-DDTHH:MM:SS.sssZ), ` +
        `and "${raw}" is not`,
    )
  }
  return raw
}

export function requireObject(value: unknown, field: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContractViolation(`${field} must be an object`)
  }
  return value as Record<string, unknown>
}

/**
 * Lê o envelope e delega o payload ao validador do tipo.
 *
 * `expectedType` é obrigatório: um consumidor que aceita qualquer `eventType`
 * é um consumidor que processa o evento errado em silêncio quando o binding da
 * fila muda.
 */
export function parseEnvelope<Type extends string, Payload>(
  raw: unknown,
  expectedType: Type,
  parsePayload: (payload: Record<string, unknown>) => Payload,
): EventEnvelope<Type, Payload> {
  const record = requireObject(raw, 'envelope')
  const eventType = requireString(record['eventType'], 'envelope.eventType')
  if (eventType !== expectedType) {
    throw new ContractViolation(
      `envelope.eventType must be "${expectedType}", and "${eventType}" is not`,
    )
  }
  const payloadVersion = requireNonNegativeInteger(
    record['payloadVersion'],
    'envelope.payloadVersion',
  )
  if (payloadVersion < 1) {
    throw new ContractViolation('envelope.payloadVersion starts at 1')
  }
  return {
    eventId: requireString(record['eventId'], 'envelope.eventId'),
    eventType: expectedType,
    correlationId: requireString(record['correlationId'], 'envelope.correlationId'),
    occurredAt: requireTimestamp(record['occurredAt'], 'envelope.occurredAt'),
    payloadVersion,
    payload: parsePayload(requireObject(record['payload'], 'envelope.payload')),
  }
}
