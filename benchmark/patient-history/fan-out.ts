// O FAN-OUT: como se monta o histórico de um paciente quando os dados são
// autônomos.
//
// Duas chamadas, a dois serviços, e a SEGUNDA DEPENDE DA PRIMEIRA. Isso não é
// detalhe de implementação: a Farmácia não tem o conceito de paciente, então
// só o Prontuário sabe quais prescrições pedir por dispensação. Não existe
// versão paralela desta composição — e é por isso que `parallelisableRequests`
// vale zero no `results.json`.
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
// ───────────────────────────────────────────────────────────────────────────
// O GANCHO `betweenReads` é o que torna a LEITURA RASGADA determinística.
//
// Ele é chamado DEPOIS que a primeira leitura terminou e ANTES de a segunda
// começar, e o que ele faz é aguardado até o fim. Não há corrida: uma
// demonstração que dependa de ganhar uma corrida é uma demonstração que
// algumas vezes não acontece, e um artefato versionado que dependa disso não
// regenera idêntico.
//
// O que o gancho prova é o que importa: COMO NÃO HÁ TRANSAÇÃO cobrindo as duas
// leituras, qualquer escrita que caia entre elas aparece no resultado pela
// metade. Forçá-la a cair ali é mostrar o modo de falha, não fabricá-lo.
import { Buffer } from 'node:buffer'

export interface MeasuredCall {
  readonly service: 'ehr' | 'pharmacy'
  readonly method: string
  /** Caminho + query, como foi para o fio. */
  readonly target: string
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

export interface FanOutResult {
  readonly patientId: string
  readonly prescriptions: readonly ComposedPrescription[]
  readonly calls: readonly MeasuredCall[]
}

export interface FanOutHooks {
  readonly betweenReads?: () => Promise<void>
}

interface JsonCall<T> {
  readonly call: MeasuredCall
  readonly body: T
}

async function measuredGet<T>(
  service: 'ehr' | 'pharmacy',
  baseUrl: string,
  target: string,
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

interface PharmacyDispensationsBody {
  readonly dispensations: readonly {
    readonly dispensationId: string
    readonly prescriptionId: string
  }[]
}

export async function fanOutPatientHistory(
  ehrBaseUrl: string,
  pharmacyBaseUrl: string,
  patientId: string,
  hooks: FanOutHooks = {},
): Promise<FanOutResult> {
  // CHAMADA 1 — o Prontuário. Só ele sabe quais prescrições são deste paciente.
  const first = await measuredGet<EhrPrescriptionsBody>(
    'ehr',
    ehrBaseUrl,
    `/patients/${encodeURIComponent(patientId)}/prescriptions`,
  )

  // A escrita interleavada, quando o medidor pede uma. Aguardada até o fim:
  // o que se demonstra é a ausência de transação entre as duas leituras, não
  // uma corrida.
  if (hooks.betweenReads !== undefined) await hooks.betweenReads()

  const prescriptionIds = first.body.prescriptions.map((entry) => entry.prescriptionId)

  // CHAMADA 2 — a Farmácia, com a lista que veio da chamada 1. Ela não aceita
  // um identificador de paciente porque não sabe o que é um paciente.
  const second = await measuredGet<PharmacyDispensationsBody>(
    'pharmacy',
    pharmacyBaseUrl,
    `/dispensations?prescriptionIds=${encodeURIComponent(prescriptionIds.join(','))}`,
  )

  const dispensationByPrescription = new Map(
    second.body.dispensations.map((entry) => [entry.prescriptionId, entry.dispensationId]),
  )

  return {
    patientId,
    prescriptions: first.body.prescriptions.map((entry) => ({
      prescriptionId: entry.prescriptionId,
      status: entry.status,
      dispensationId: dispensationByPrescription.get(entry.prescriptionId) ?? null,
    })),
    calls: [first.call, second.call],
  }
}

export interface ByteTotals {
  readonly ehr: number
  readonly pharmacy: number
  readonly total: number
}

export function responseBytesOf(calls: readonly MeasuredCall[]): ByteTotals {
  return totals(calls, (call) => call.responseBytes)
}

export function requestTargetBytesOf(calls: readonly MeasuredCall[]): ByteTotals {
  return totals(calls, (call) => call.requestTargetBytes)
}

function totals(
  calls: readonly MeasuredCall[],
  of: (call: MeasuredCall) => number,
): ByteTotals {
  const ehr = calls.filter((call) => call.service === 'ehr').reduce((sum, call) => sum + of(call), 0)
  const pharmacy = calls
    .filter((call) => call.service === 'pharmacy')
    .reduce((sum, call) => sum + of(call), 0)
  return { ehr, pharmacy, total: ehr + pharmacy }
}
