// O FAN-OUT: como se monta o histórico de um paciente quando os dados são
// autônomos.
//
// ───────────────────────────────────────────────────────────────────────────
// A FASE 3 MUDOU A FORMA DO PROBLEMA, E ISSO É O ACHADO DESTA COLUNA.
//
// Com dois serviços o fan-out era uma CORRENTE: duas chamadas, e a segunda
// não podia começar antes de a primeira responder, porque a Farmácia não tem o
// conceito de paciente e a lista de receitas só o Prontuário tem.
//
// Com o Laboratório ele vira um GRAFO. O Laboratório **tem** o conceito de
// paciente — um exame é pedido PARA UM PACIENTE —, e por isso a chamada a ele
// não depende de ninguém. A composição passa a ser:
//
//     rodada 1:  ehr  ‖  laboratory        (as duas podem sair juntas)
//     rodada 2:  pharmacy                  (precisa dos ids que a rodada 1 trouxe)
//
// Três requisições, DUAS rodadas. O terceiro serviço acrescentou uma
// requisição e NÃO acrescentou uma rodada — e isso é mais interessante do que
// se tivesse acrescentado, porque mostra que o custo do fan-out tem duas
// dimensões que crescem por motivos diferentes: o número de chamadas cresce
// com os serviços, e a PROFUNDIDADE cresce com as dependências entre eles.
// `servicesThatMustBeUp`, que é o que machuca, cresce com os serviços.
//
// AS RODADAS SÃO EXECUTADAS, NÃO DECLARADAS. A rodada 1 roda com
// `Promise.allSettled`, de verdade, em paralelo. Um artefato que afirmasse
// "paralelizável" sobre um código que chama em sequência estaria publicando
// uma propriedade que ninguém exerce — e este repositório já decidiu o que
// pensa de número que vem de lugar nenhum.
//
// ───────────────────────────────────────────────────────────────────────────
// COMO OS BYTES SÃO CONTADOS, e o que fica DE FORA da conta.
//
// CONTADO: o corpo da resposta, como ele chega, em bytes UTF-8; e o alvo da
// requisição (caminho + query), que é onde o fan-out carrega a lista de
// identificadores para a Farmácia.
//
// NÃO CONTADO: cabeçalhos HTTP, enquadramento TCP/TLS, e absolutamente nada
// do medidor — nem o JSON que ele monta, nem o `results.json` que ele grava.
// A regra é "o que o servidor escreveu como corpo", e ela é conferida por um
// SEGUNDO MEDIDOR INDEPENDENTE: cada chamada guarda também o `content-length`
// que o servidor declarou, e `patient-history.spec.ts` assere que os dois
// números batem em todas as chamadas. Duas medições independentes da mesma
// quantidade é o que impede a conta de incluir o medidor sem ninguém notar.
//
// A ORDEM DE `calls` É A ORDEM DECLARADA, não a ordem de chegada. Com a rodada
// 1 em paralelo, qual das duas respostas chega primeiro é do sistema
// operacional — e um `results.json` versionado que dependesse disso não
// regeneraria idêntico.
//
// ───────────────────────────────────────────────────────────────────────────
// O GANCHO `betweenWaves` é o que torna a LEITURA RASGADA determinística.
//
// Ele é chamado DEPOIS que a rodada 1 terminou e ANTES de a rodada 2 começar,
// e o que ele faz é aguardado até o fim. Não há corrida: uma demonstração que
// dependa de ganhar uma corrida é uma demonstração que algumas vezes não
// acontece, e um artefato versionado que dependa disso não regenera idêntico.
//
// O que o gancho prova é o que importa: COMO NÃO HÁ TRANSAÇÃO cobrindo as
// leituras, qualquer escrita que caia entre elas aparece no resultado pela
// metade. Forçá-la a cair ali é mostrar o modo de falha, não fabricá-lo.
import { Buffer } from 'node:buffer'

export type FanOutService = 'ehr' | 'laboratory' | 'pharmacy'

/**
 * O MODELO DE LEITURA, que a Fase 4 trouxe, é a segunda estratégia — e ele
 * mede com a MESMA régua.
 *
 * `measuredGet` é compartilhado de propósito: duas funções de medição, uma por
 * estratégia, seriam duas chances de contar bytes de formas diferentes, e aí a
 * comparação lado a lado compararia os medidores em vez das estratégias.
 */
export type MeasuredService = FanOutService | 'readmodel'

/**
 * A ORDEM DECLARADA dos serviços. Ela decide a ordem de `calls`, a ordem dos
 * totais de bytes e qual falha é reportada quando mais de um serviço está
 * fora. Uma ordem que viesse da chegada das respostas faria o artefato mudar
 * entre execuções.
 */
export const FAN_OUT_SERVICES: readonly FanOutService[] = ['ehr', 'laboratory', 'pharmacy']

export interface MeasuredCall {
  readonly service: MeasuredService
  readonly method: string
  /** Caminho + query, como foi para o fio. */
  readonly target: string
  /** Em que rodada ela saiu. A rodada 1 é a que não depende de ninguém. */
  readonly wave: number
  readonly status: number
  readonly requestTargetBytes: number
  readonly responseBytes: number
  /** O que o SERVIDOR declarou. A segunda medição, independente da primeira. */
  readonly declaredContentLength: number
}

export interface ComposedPrescription {
  readonly prescriptionId: string
  /** O estado que o PRONTUÁRIO reportou. */
  readonly status: 'pending' | 'fulfilled' | 'unfulfilled'
  /** A dispensação que a FARMÁCIA reportou, ou `null`. */
  readonly dispensationId: string | null
}

export interface ComposedExam {
  readonly examId: string
  /** O estado que o LABORATÓRIO reportou. */
  readonly status: 'collected' | 'resulted'
  /** O laudo que o LABORATÓRIO reportou, ou `null`. */
  readonly reportId: string | null
}

export interface FanOutResult {
  readonly patientId: string
  readonly prescriptions: readonly ComposedPrescription[]
  readonly exams: readonly ComposedExam[]
  readonly calls: readonly MeasuredCall[]
}

export interface FanOutHooks {
  readonly betweenWaves?: () => Promise<void>
}

/**
 * A composição não terminou porque um serviço não respondeu.
 *
 * Ela nomeia O SERVIÇO, e isso é o que a evidência de amplificação de falha
 * precisa: "falhou" sem dizer onde não distingue derrubar a Farmácia de
 * derrubar o Laboratório, e é exatamente essa distinção que transforma
 * `servicesThatMustBeUp` num número medido em vez de contado à mão.
 */
export class FanOutIncomplete extends Error {
  constructor(
    readonly failedAtService: FanOutService,
    readonly errorCode: string,
  ) {
    super(`the fan-out could not reach the ${failedAtService}: ${errorCode}`)
    this.name = 'FanOutIncomplete'
  }
}

export interface JsonCall<T> {
  readonly call: MeasuredCall
  readonly body: T
}

export async function measuredGet<T>(
  service: MeasuredService,
  baseUrl: string,
  target: string,
  wave: number,
): Promise<JsonCall<T>> {
  const response = await fetch(`${baseUrl}${target}`, { method: 'GET' })
  const text = await response.text()
  const declared = Number.parseInt(response.headers.get('content-length') ?? '-1', 10)
  if (!response.ok) {
    throw new Error(`GET ${baseUrl}${target} answered ${response.status}: ${text}`)
  }
  return {
    call: {
      service,
      method: 'GET',
      target,
      wave,
      status: response.status,
      requestTargetBytes: Buffer.byteLength(target, 'utf8'),
      responseBytes: Buffer.byteLength(text, 'utf8'),
      declaredContentLength: declared,
    },
    body: JSON.parse(text) as T,
  }
}

interface EhrPrescriptionsBody {
  readonly prescriptions: readonly {
    readonly prescriptionId: string
    readonly status: 'pending' | 'fulfilled' | 'unfulfilled'
  }[]
}

interface LaboratoryExamsBody {
  readonly exams: readonly {
    readonly examId: string
    readonly status: 'collected' | 'resulted'
    readonly reportId: string | null
  }[]
}

interface PharmacyDispensationsBody {
  readonly dispensations: readonly {
    readonly dispensationId: string
    readonly prescriptionId: string
  }[]
}

export interface FanOutEndpoints {
  readonly ehr: string
  readonly laboratory: string
  readonly pharmacy: string
}

/**
 * O código de erro de rede, extraído de um `TypeError` do `fetch`.
 *
 * `ECONNREFUSED` é o que um processo morto produz. O campo é lido do `cause`
 * porque é lá que o `undici` o põe; quando ele não estiver lá, o artefato
 * grava `UNKNOWN` em vez de inventar um código.
 */
export function networkCodeOf(error: unknown): string {
  const cause = (error as { cause?: { code?: unknown } }).cause
  return typeof cause?.code === 'string' ? cause.code : 'UNKNOWN'
}

export async function fanOutPatientHistory(
  endpoints: FanOutEndpoints,
  patientId: string,
  hooks: FanOutHooks = {},
): Promise<FanOutResult> {
  const encoded = encodeURIComponent(patientId)

  // ── RODADA 1 — as duas chamadas que não dependem de ninguém, juntas.
  //
  // `allSettled` e não `all`: com `all`, qual rejeição chega primeiro é do
  // sistema operacional, e a evidência de queda passaria a nomear um serviço
  // diferente em execuções diferentes. Com `allSettled` as duas terminam e a
  // falha reportada é a PRIMEIRA NA ORDEM DECLARADA.
  const firstWave = await Promise.allSettled([
    measuredGet<EhrPrescriptionsBody>('ehr', endpoints.ehr, `/patients/${encoded}/prescriptions`, 1),
    measuredGet<LaboratoryExamsBody>(
      'laboratory',
      endpoints.laboratory,
      `/patients/${encoded}/exams`,
      1,
    ),
  ])
  const prescriptionsCall = settledOr(firstWave[0], 'ehr')
  const examsCall = settledOr(firstWave[1], 'laboratory')

  // A escrita interleavada, quando o medidor pede uma. Aguardada até o fim: o
  // que se demonstra é a ausência de transação entre as rodadas, não uma
  // corrida.
  if (hooks.betweenWaves !== undefined) await hooks.betweenWaves()

  const prescriptionIds = prescriptionsCall.body.prescriptions.map((entry) => entry.prescriptionId)

  // ── RODADA 2 — a Farmácia, com a lista que veio da rodada 1. Ela não aceita
  // um identificador de paciente porque não sabe o que é um paciente.
  let dispensationsCall: JsonCall<PharmacyDispensationsBody>
  try {
    dispensationsCall = await measuredGet<PharmacyDispensationsBody>(
      'pharmacy',
      endpoints.pharmacy,
      `/dispensations?prescriptionIds=${encodeURIComponent(prescriptionIds.join(','))}`,
      2,
    )
  } catch (error) {
    throw new FanOutIncomplete('pharmacy', networkCodeOf(error))
  }

  const dispensationByPrescription = new Map(
    dispensationsCall.body.dispensations.map((entry) => [
      entry.prescriptionId,
      entry.dispensationId,
    ]),
  )

  return {
    patientId,
    prescriptions: prescriptionsCall.body.prescriptions.map((entry) => ({
      prescriptionId: entry.prescriptionId,
      status: entry.status,
      dispensationId: dispensationByPrescription.get(entry.prescriptionId) ?? null,
    })),
    exams: examsCall.body.exams.map((entry) => ({
      examId: entry.examId,
      status: entry.status,
      reportId: entry.reportId,
    })),
    // ORDEM DECLARADA, não ordem de chegada.
    calls: [prescriptionsCall.call, examsCall.call, dispensationsCall.call],
  }
}

function settledOr<T>(
  settled: PromiseSettledResult<JsonCall<T>> | undefined,
  service: FanOutService,
): JsonCall<T> {
  if (settled === undefined) throw new Error(`the ${service} call was not even attempted`)
  if (settled.status === 'rejected') {
    throw new FanOutIncomplete(service, networkCodeOf(settled.reason))
  }
  return settled.value
}

export interface ByteTotals {
  readonly ehr: number
  readonly laboratory: number
  readonly pharmacy: number
  readonly total: number
}

export function responseBytesOf(calls: readonly MeasuredCall[]): ByteTotals {
  return totals(calls, (call) => call.responseBytes)
}

export function requestTargetBytesOf(calls: readonly MeasuredCall[]): ByteTotals {
  return totals(calls, (call) => call.requestTargetBytes)
}

function totals(calls: readonly MeasuredCall[], of: (call: MeasuredCall) => number): ByteTotals {
  const perService = (service: FanOutService): number =>
    calls.filter((call) => call.service === service).reduce((sum, call) => sum + of(call), 0)
  const ehr = perService('ehr')
  const laboratory = perService('laboratory')
  const pharmacy = perService('pharmacy')
  return { ehr, laboratory, pharmacy, total: ehr + laboratory + pharmacy }
}

/** Quantas rodadas a composição precisou. DERIVADO das chamadas, não escrito. */
export function waveCountOf(calls: readonly MeasuredCall[]): number {
  return Math.max(...calls.map((call) => call.wave))
}

/** O maior número de chamadas que saíram juntas. DERIVADO. */
export function widestWaveOf(calls: readonly MeasuredCall[]): number {
  const perWave = new Map<number, number>()
  for (const call of calls) perWave.set(call.wave, (perWave.get(call.wave) ?? 0) + 1)
  return Math.max(...perWave.values())
}

/** Quantas chamadas estão na corrente mais longa: uma por rodada. DERIVADO. */
export function longestChainOf(calls: readonly MeasuredCall[]): number {
  return waveCountOf(calls)
}
