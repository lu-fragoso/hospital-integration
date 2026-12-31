// A SEGUNDA ESTRATÉGIA — a mesma pergunta, respondida pelo modelo de leitura.
//
// ───────────────────────────────────────────────────────────────────────────
// ELA NÃO SUBSTITUI A PRIMEIRA. O `fan_out` continua executável, continua
// medido e continua no mesmo `results.json`, para sempre. É a §7.3 do plano
// por extenso: "o erro fácil seria apagar o fan-out quando o modelo de leitura
// chegar. Ele fica. Um leitor que chegue no fim ainda roda o problema."
//
// ───────────────────────────────────────────────────────────────────────────
// A MESMA RÉGUA, DE PROPÓSITO.
//
// `measuredGet` vem de `fan-out.ts` e é o MESMO: mesma contagem de bytes,
// mesma conferência contra o `content-length` declarado pelo servidor, mesmo
// campo `wave`. Duas funções de medição — uma por estratégia — seriam duas
// chances de contar diferente, e a comparação lado a lado compararia os
// medidores em vez das estratégias.
//
// ───────────────────────────────────────────────────────────────────────────
// UMA RODADA, E ELA NÃO É UMA VITÓRIA DE PARALELISMO.
//
// `waves: 1` aqui significa uma coisa diferente de `waves: 2` lá. No fan-out a
// segunda rodada existe porque a Farmácia não sabe o que é um paciente e
// precisa dos identificadores que o Prontuário devolve — é DEPENDÊNCIA. Aqui
// não há segunda chamada para depender de nada, porque a composição já
// aconteceu: ela acontece quando o evento chega, não quando a pergunta é
// feita. O que o modelo de leitura move não é trabalho paralelo — é trabalho
// para OUTRO momento, e o preço desse deslocamento é o atraso que este mesmo
// artefato publica em eventos.
import { measuredGet, networkCodeOf, type MeasuredCall } from './fan-out.ts'

/** Uma entrada do histórico, na forma em que o modelo de leitura a devolve. */
export interface ReadModelEntry {
  readonly kind: 'exam' | 'prescription'
  readonly entryId: string
  readonly status: string
  readonly linkedId: string | null
}

interface HistoryBody {
  readonly patientId: string
  readonly entries: readonly ReadModelEntry[]
}

export interface ReadModelResult {
  readonly patientId: string
  readonly entries: readonly ReadModelEntry[]
  readonly calls: readonly MeasuredCall[]
}

/**
 * A composição falhou porque o modelo de leitura não respondeu.
 *
 * Nomeia o serviço, como `FanOutIncomplete` — e aqui o serviço é SEMPRE o
 * mesmo, que é justamente o número que a estratégia publica:
 * `servicesThatMustBeUp: 1`.
 */
export class ReadModelUnreachable extends Error {
  constructor(readonly errorCode: string) {
    super(`the read model did not answer: ${errorCode}`)
    this.name = 'ReadModelUnreachable'
  }
}

export async function readPatientHistory(
  baseUrl: string,
  patientId: string,
): Promise<ReadModelResult> {
  const encoded = encodeURIComponent(patientId)
  let answered
  try {
    answered = await measuredGet<HistoryBody>(
      'readmodel',
      baseUrl,
      `/patients/${encoded}/history`,
      1,
    )
  } catch (error) {
    throw new ReadModelUnreachable(networkCodeOf(error))
  }
  return {
    patientId: answered.body.patientId,
    entries: answered.body.entries,
    calls: [answered.call],
  }
}

export interface ReadModelByteTotals {
  readonly readmodel: number
  readonly total: number
}

export function readModelResponseBytes(calls: readonly MeasuredCall[]): ReadModelByteTotals {
  const total = calls.reduce((sum, call) => sum + call.responseBytes, 0)
  return { readmodel: total, total }
}

export function readModelRequestTargetBytes(
  calls: readonly MeasuredCall[],
): ReadModelByteTotals {
  const total = calls.reduce((sum, call) => sum + call.requestTargetBytes, 0)
  return { readmodel: total, total }
}
