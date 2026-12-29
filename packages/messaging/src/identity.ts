// IDENTIDADE DETERMINÍSTICA, alocada pelo banco.
//
// A restrição global: `PRE-00001`, `DSP-00001`, `RSV-00001`, `SAGA-00001`,
// "gerados por sequência por agregado, nunca por UUID aleatório". A razão é
// concreta e não estética: `benchmark/patient-history/results.json` é
// versionado e guardado por `git diff --exit-code` no CI. Um identificador
// sorteado faria o arquivo mudar a cada execução e o guarda ficaria vermelho
// sem que nada tivesse mudado — e a resposta óbvia a um guarda assim é
// desligá-lo.
//
// A SEQUÊNCIA É LIDA DENTRO DA TRANSAÇÃO DO CHAMADOR, pelo mesmo executor que
// grava a linha. Isso tem uma consequência que vale declarar: `nextval` NÃO
// volta atrás num `ROLLBACK` — uma transação recusada consome um número e
// deixa um buraco na sequência. É o mesmo custo que o agregado `Prescription`
// já assume ao receber a identidade antes de validar, está escrito lá, e o
// contrário (numerar depois de validar) exigiria um segundo caminho de
// gravação só para isso.
import { sql } from 'kysely'
import type { SqlExecutor } from './sql-executor.ts'

/** Nome de sequência aceitável: sem aspas, sem espaço, opcionalmente qualificado. */
const SEQUENCE_NAME = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/

export interface IdFactory {
  next(executor: SqlExecutor): Promise<string>
}

/**
 * `<prefix><numero preenchido com zeros>` — `PRE-00001`, `RSV-00001`.
 *
 * `width` é explícito porque ele é o teto silencioso da numeração: com 5
 * dígitos, o registro 100000 passa a ter 6 e deixa de ordenar lexicamente
 * junto com os anteriores. Declarar o número aqui é o que torna esse limite
 * uma decisão em vez de uma surpresa.
 */
export class SequenceIdFactory implements IdFactory {
  constructor(
    private readonly sequence: string,
    private readonly prefix: string,
    private readonly width: number,
  ) {
    if (!SEQUENCE_NAME.test(sequence)) {
      throw new Error(
        `"${sequence}" is not a sequence name. The name is cast to regclass, not interpolated ` +
          'into the statement, and this check keeps it that way by construction.',
      )
    }
    if (!Number.isInteger(width) || width < 1) {
      throw new Error(`an id width of ${width} is not a width`)
    }
    if (prefix.length === 0) {
      throw new Error('an id with no prefix is a number, and this repository reads its ids')
    }
  }

  async next(executor: SqlExecutor): Promise<string> {
    // O nome da sequência viaja como PARÂMETRO e é convertido para `regclass`
    // pelo Postgres. Interpolá-lo no texto faria desta função um lugar por
    // onde entra SQL vindo de fora.
    const result = await sql<{ value: string }>`
      SELECT nextval(${this.sequence}::regclass)::text AS value
    `.execute(executor)
    const row = result.rows[0]
    if (row === undefined) {
      throw new Error(`sequence ${this.sequence} returned no value`)
    }
    return `${this.prefix}${row.value.padStart(this.width, '0')}`
  }
}

/**
 * A implementação determinística para testes de unidade — um contador em
 * memória, com a mesma forma de saída.
 *
 * Ela NÃO é usada por nenhum serviço nem pelo benchmark: lá o contador é a
 * sequência do Postgres, que já é determinística porque o banco é recriado
 * pela migration e o benchmark reinicia as suas sequências. Esta existe para
 * os testes que não abrem banco.
 */
export class CountingIdFactory implements IdFactory {
  private issued = 0

  constructor(
    private readonly prefix: string,
    private readonly width = 5,
  ) {}

  next(): Promise<string> {
    this.issued += 1
    return Promise.resolve(`${this.prefix}${String(this.issued).padStart(this.width, '0')}`)
  }

  get count(): number {
    return this.issued
  }
}
