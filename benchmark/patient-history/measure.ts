// A MEDIÇÃO DO CUSTO DA AUTONOMIA DE DADOS — o artefato da §7.3.
//
// Ele é commitado NESTA FASE, três fases antes do CQRS que o resolve, e o
// README ao lado diz, naquele commit, que nada neste repositório o resolve
// ainda. A ordem no git é parte da demonstração: `git log --follow
// benchmark/patient-history/` prova que o problema foi publicado antes da
// solução.
//
// A FASE 3 TROUXE O TERCEIRO SERVIÇO, e todo número daqui se moveu. O que
// mudou de verdade, e está medido abaixo:
//
//   * a pergunta ficou maior — o histórico agora inclui os EXAMES do paciente;
//   * `servicesThatMustBeUp` foi de 2 para 3, e os TRÊS foram medidos matando
//     um processo de cada vez;
//   * o `JOIN` negado atravessa TRÊS schemas, e continua sendo negado;
//   * a faxina do banco custa mais uma conexão, porque há mais um schema;
//   * e a composição deixou de ser uma CORRENTE e virou um GRAFO. Ver
//     `fan-out.ts`: o Laboratório conhece o paciente, então a chamada a ele
//     não espera ninguém.
//
// QUATRO EVIDÊNCIAS, e as duas primeiras são as que quase todo material pula:
//
//   1. O `JOIN` NÃO RODA. Não é "ficou mais difícil": o Postgres recusa com
//      `42501`, e a recusa é gravada DENTRO do JSON, não só num teste. O
//      controle — a mesma consulta por um papel que pode atravessar — é o que
//      transforma a recusa em evidência: a consulta é legítima, os dados estão
//      lá, e o que a impede é permissão.
//   2. LEITURA RASGADA, por interleaving DETERMINÍSTICO. Uma escrita cai entre
//      as duas rodadas do fan-out, por barreira explícita e não por corrida,
//      e o resultado composto passa a descrever um estado que o banco NUNCA
//      TEVE. O controle, sem a escrita, é consistente.
//   3. REQUISIÇÕES E BYTES, contra os três serviços de pé, com os bytes
//      conferidos por uma segunda medição independente (ver `fan-out.ts`).
//   4. SERVIÇOS QUE PRECISAM ESTAR DE PÉ, medido DERRUBANDO CADA UM. É a
//      amplificação de falha: a conta que faz a autonomia parecer cara.
//
// DETERMINISMO. Cada fase começa por `resetToSeed`, que devolve o banco ao
// estado em que as migrations o deixaram, inclusive as sequências. Os
// identificadores saem de sequência, os relógios dos serviços são fixos, e
// nenhuma resposta medida carrega instante. Duas execuções produzem o mesmo
// arquivo, byte a byte, e o CI guarda isso com `git diff --exit-code`.
import { join } from 'node:path'
import type { Client } from 'pg'
import { connectAs, localEnvironment, resetToSeed, type Environment } from '@hospital/persistence'
import {
  fanOutPatientHistory,
  longestChainOf,
  requestTargetBytesOf,
  responseBytesOf,
  waveCountOf,
  widestWaveOf,
  FanOutIncomplete,
  FAN_OUT_SERVICES,
  type ByteTotals,
  type ComposedExam,
  type ComposedPrescription,
  type FanOutEndpoints,
  type FanOutService,
  type MeasuredCall,
} from './fan-out.ts'
import { ehrSagaQueue } from '@hospital/ehr'
import { pharmacySagaQueue } from '@hospital/pharmacy'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import { BENCHMARK_TOPOLOGY_PREFIX, startServices, type StartedServices } from './services.ts'

/**
 * Onde o artefato mora.
 *
 * Ele fica AQUI e não em `run.ts` por um motivo que custou uma rodada: `run.ts`
 * é um script com efeito — importá-lo EXECUTA a medição. O spec precisava só
 * do caminho, importou o script, e passou a rodar o benchmark duas vezes ao
 * mesmo tempo, disputando as portas dos serviços filhos. Caminho é dado;
 * dado mora no módulo sem efeito.
 */
export const RESULTS_PATH = join(__dirname, 'results.json')

/** O paciente da pergunta. Ele é do seed, e tem prescrição e exame antes de o benchmark rodar. */
export const SUBJECT_PATIENT = 'PAT-0001'

/** O pedido que o benchmark emite em cada fase, literal e sem relógio. */
export const ISSUED_PRESCRIPTION = {
  patientId: SUBJECT_PATIENT,
  prescriberCrm: 'CRM/MG 100001',
  issuedOn: '2026-03-01',
  lines: [
    {
      medicationId: 'MED-00001',
      quantity: 2,
      dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
    },
  ],
} as const

/**
 * A pergunta que as duas estratégias respondem — e, nesta fase, a única que
 * existe responde.
 *
 * É a MESMA consulta que o `JOIN` negado faria, e ela ficou maior na Fase 3:
 * atravessa `ehr`, `pharmacy` e `laboratory`. Não é coincidência que o fan-out
 * tenha ficado maior junto — o fan-out existe porque esta consulta não roda.
 *
 * É UM `UNION ALL` E NÃO UM `JOIN` DE TRÊS TABELAS, e a diferença não é
 * estilo: prescrições e exames são duas listas INDEPENDENTES do mesmo
 * paciente, e juntá-las por `JOIN` produziria o produto cartesiano das duas —
 * duas prescrições e dois exames virariam quatro linhas que não existem.
 *
 * O `ORDER BY` USA APELIDO PORQUE NUM `UNION` NÃO HÁ OUTRO NOME ENDEREÇÁVEL —
 * e por isso os apelidos foram escolhidos para NÃO colidirem com nome de
 * coluna nenhuma das tabelas (`kind`, `entry_id`, `entry_status`, `linked_id`).
 * É a mesma mitigação de `packages/saga/testing/harness.ts`: a Fase 1 perdeu
 * uma rodada com um `ORDER BY` que o Postgres resolveu contra um apelido de
 * saída em vez da coluna.
 */
export const GROUND_TRUTH_SQL =
  "SELECT 'prescription' AS kind, p.id AS entry_id, p.status AS entry_status, " +
  'd.id AS linked_id ' +
  'FROM ehr.prescriptions p ' +
  'LEFT JOIN pharmacy.dispensations d ON d.prescription_id = p.id ' +
  'WHERE p.patient_id = $1 ' +
  'UNION ALL ' +
  "SELECT 'exam', e.id, e.status, r.id " +
  'FROM laboratory.exams e ' +
  'LEFT JOIN laboratory.reports r ON r.exam_id = e.id ' +
  'WHERE e.patient_id = $1 ' +
  'ORDER BY kind, entry_id'

interface GroundTruthRow {
  readonly kind: 'prescription' | 'exam'
  readonly entry_id: string
  readonly entry_status: string
  readonly linked_id: string | null
}

export interface GroundTruthEntry {
  readonly kind: 'prescription' | 'exam'
  readonly entryId: string
  readonly status: string
  /** A dispensação, para uma prescrição; o laudo, para um exame. */
  readonly linkedId: string | null
}

async function groundTruth(environment: Environment): Promise<readonly GroundTruthEntry[]> {
  // Como ADMIN, que é o único papel deste banco autorizado a atravessar os
  // três schemas. Nenhum serviço conecta assim; este medidor conecta porque o
  // seu trabalho é justamente mostrar o que a travessia custa.
  const client = await connectAs('admin', environment)
  try {
    const result = await client.query<GroundTruthRow>(GROUND_TRUTH_SQL, [SUBJECT_PATIENT])
    return result.rows.map((row) => ({
      kind: row.kind,
      entryId: row.entry_id,
      status: row.entry_status,
      linkedId: row.linked_id,
    }))
  } finally {
    await client.end()
  }
}

export interface DeniedJoinEvidence {
  readonly statement: string
  readonly schemasCrossed: readonly string[]
  readonly connectedAs: { readonly currentUser: string; readonly isSuperuser: boolean }
  readonly outcome: 'denied'
  readonly sqlstate: string
  readonly messageRecorded: false
  readonly whyTheMessageIsNotRecorded: string
  readonly control: {
    readonly describedAs: string
    readonly outcome: 'ok'
    readonly rows: number
    readonly answer: readonly GroundTruthEntry[]
  }
}

async function measureDeniedJoin(environment: Environment): Promise<DeniedJoinEvidence> {
  const client: Client = await connectAs('ehr_app', environment)
  let sqlstate = ''
  let identity: { currentUser: string; isSuperuser: boolean }
  try {
    const who = await client.query<{ current_user: string; is_superuser: boolean }>(
      'SELECT current_user AS current_user, ' +
        '(SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS is_superuser',
    )
    const row = who.rows[0]
    if (row === undefined) throw new Error('the identity query returned no row')
    identity = { currentUser: row.current_user, isSuperuser: row.is_superuser }
    try {
      await client.query(GROUND_TRUTH_SQL, [SUBJECT_PATIENT])
      throw new Error(
        'the cross-service query ran as ehr_app. The data boundary this repository demonstrates ' +
          'is not in place, and every claim of this artefact is void.',
      )
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (typeof code !== 'string') throw error
      sqlstate = code
    }
  } finally {
    await client.end()
  }

  const answer = await groundTruth(environment)
  return {
    statement: GROUND_TRUTH_SQL,
    // TRÊS SCHEMAS A PARTIR DA FASE 3, e `ehr_app` não alcança dois deles. A
    // recusa não ficou "mais forte" — ela só passou a ter mais de uma razão.
    schemasCrossed: ['ehr', 'pharmacy', 'laboratory'],
    connectedAs: identity,
    outcome: 'denied',
    sqlstate,
    messageRecorded: false,
    whyTheMessageIsNotRecorded:
      'the SQLSTATE is the contract; the message text changes with locale and server version, ' +
      'and an artifact that pinned it would break on a machine that speaks another language',
    control: {
      describedAs: 'the same statement, run by a role that may cross all three schemas',
      outcome: 'ok',
      rows: answer.length,
      answer,
    },
  }
}

interface PumpBody {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly rounds: number
}

export interface SettleTrace {
  /** Quantas vezes o Prontuário e a Farmácia foram bombeados até nenhum ter trabalho. */
  readonly drives: number
  readonly published: readonly string[]
  readonly handled: readonly string[]
}

async function post(baseUrl: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`POST ${baseUrl}${path} answered ${response.status}: ${text}`)
  return JSON.parse(text) as unknown
}

/**
 * Move o sistema até ele parar de ter o que fazer.
 *
 * Por CHAMADA, nunca por espera: cada rodada bombeia o Prontuário e a Farmácia
 * e o laço para quando nenhum dos dois publicou nem processou nada. Um `sleep`
 * aqui seria o começo de um benchmark que às vezes mede o estado errado.
 *
 * O LABORATÓRIO NÃO É BOMBEADO, e não é esquecimento: ele não tem outbox nem
 * inbox. Ver `apps/laboratory/src/service.ts` — ele não participa da saga, e o
 * único fato que ele publica vai para um cliente por WebSocket.
 */
async function settle(services: StartedServices): Promise<SettleTrace> {
  const published: string[] = []
  const handled: string[] = []
  for (let drive = 1; drive <= 8; drive += 1) {
    const ehr = (await post(services.ehr.baseUrl, '/internal/messaging/pump')) as PumpBody
    const pharmacy = (await post(
      services.pharmacy.baseUrl,
      '/internal/messaging/pump',
    )) as PumpBody
    for (const report of [ehr, pharmacy]) {
      if (report.failed.length > 0) {
        throw new Error(`a message was refused while settling: ${JSON.stringify(report.failed)}`)
      }
      published.push(...report.published)
      handled.push(...report.handled)
    }
    const moved =
      ehr.published.length + ehr.handled.length + pharmacy.published.length + pharmacy.handled.length
    if (moved === 0) return { drives: drive, published, handled }
  }
  throw new Error('the two services never settled; a handler is producing the event that drives it')
}

interface IssuedBody {
  readonly prescriptionId: string
  readonly sagaId: string
  readonly status: string
}

async function issue(services: StartedServices): Promise<IssuedBody> {
  return (await post(services.ehr.baseUrl, '/prescriptions', ISSUED_PRESCRIPTION)) as IssuedBody
}

function endpointsOf(services: StartedServices): FanOutEndpoints {
  return {
    ehr: services.ehr.baseUrl,
    laboratory: services.laboratory.baseUrl,
    pharmacy: services.pharmacy.baseUrl,
  }
}

export interface FanOutMeasurement {
  readonly available: true
  readonly servicesThatMustBeUp: number
  readonly serviceNames: readonly string[]
  readonly requests: number
  /**
   * Quantas RODADAS a composição precisou, e quantas chamadas puderam sair
   * juntas. Os dois campos substituíram `sequentialRequests` e
   * `parallelisableRequests`, que descreviam uma corrente de duas chamadas e
   * não descrevem um grafo. Ver `$comment` no topo do arquivo.
   */
  readonly waves: number
  readonly requestsOnTheLongestChain: number
  readonly requestsThatCanShareAWave: number
  readonly callsByWave: readonly { readonly wave: number; readonly services: readonly string[] }[]
  readonly whatOverlapsAndWhatCannot: string
  readonly responseBytes: ByteTotals
  readonly requestTargetBytes: ByteTotals
  readonly bytesCounted: string
  readonly bytesNotCounted: string
  readonly calls: readonly MeasuredCall[]
  readonly answer: {
    readonly prescriptions: readonly ComposedPrescription[]
    readonly exams: readonly ComposedExam[]
  }
  readonly sameDataGuard: {
    readonly comparedAgainst: string
    readonly agrees: boolean
    readonly entryIds: readonly string[]
  }
}

/**
 * A resposta composta, achatada na mesma forma da consulta privilegiada.
 *
 * Achatar é o que torna o `sameDataGuard` uma comparação de verdade: as duas
 * respostas passam a ser a MESMA estrutura, e uma diferença de conteúdo não
 * pode se esconder numa diferença de forma.
 */
export function flatten(
  prescriptions: readonly ComposedPrescription[],
  exams: readonly ComposedExam[],
): readonly GroundTruthEntry[] {
  const entries: GroundTruthEntry[] = [
    ...exams.map((exam) => ({
      kind: 'exam' as const,
      entryId: exam.examId,
      status: exam.status as string,
      linkedId: exam.reportId,
    })),
    ...prescriptions.map((prescription) => ({
      kind: 'prescription' as const,
      entryId: prescription.prescriptionId,
      status: prescription.status as string,
      linkedId: prescription.dispensationId,
    })),
  ]
  // A MESMA ORDEM DO `ORDER BY kind, entry_id` do lado privilegiado.
  return entries.sort((one, other) =>
    one.kind === other.kind
      ? one.entryId.localeCompare(other.entryId)
      : one.kind.localeCompare(other.kind),
  )
}

function sameAnswer(
  composed: readonly GroundTruthEntry[],
  truth: readonly GroundTruthEntry[],
): boolean {
  if (composed.length !== truth.length) return false
  return composed.every((entry, index) => {
    const expected = truth[index]
    return (
      expected !== undefined &&
      entry.kind === expected.kind &&
      entry.entryId === expected.entryId &&
      entry.status === expected.status &&
      entry.linkedId === expected.linkedId
    )
  })
}

export interface TornReadEvidence {
  readonly howItWasForced: string
  readonly interleavedWrite: string
  readonly observed: {
    readonly prescriptionId: string
    readonly statusReportedByTheEhr: string
    readonly dispensationReportedByThePharmacy: string | null
  }
  readonly databaseBeforeTheWrite: GroundTruthEntry
  readonly databaseAfterTheWrite: GroundTruthEntry
  readonly theObservedCombinationWasNeverInTheDatabase: boolean
  readonly control: {
    readonly describedAs: string
    readonly observed: {
      readonly prescriptionId: string
      readonly statusReportedByTheEhr: string
      readonly dispensationReportedByThePharmacy: string | null
    }
    readonly consistent: boolean
  }
}

export interface Outage {
  readonly killed: string
  readonly completed: boolean
  readonly failedAtService: string
  readonly errorCode: string
}

export interface OutageEvidence {
  readonly describedAs: string
  readonly withEveryServiceUp: {
    readonly completed: boolean
    readonly prescriptions: number
    readonly exams: number
  }
  /** Um por serviço, matando um de cada vez e sem levantar de volta. */
  readonly outages: readonly Outage[]
  readonly servicesThatMustBeUp: number
}

export interface PatientHistoryResults {
  readonly $comment: readonly string[]
  readonly question: string
  readonly fixture: {
    readonly patientId: string
    readonly resetConnectionsRequired: number
    readonly resetRoles: readonly string[]
    readonly whyOneConnectionPerSchema: string
    readonly issuedPrescription: string
    readonly forwardPath: SettleTrace
  }
  readonly strategies: { readonly fan_out: FanOutMeasurement }
  readonly comparison: {
    readonly readModel: {
      readonly available: false
      readonly arrivesInPhase: number
      readonly note: string
    }
  }
  readonly deniedJoin: DeniedJoinEvidence
  readonly tornRead: TornReadEvidence
  readonly serviceOutage: OutageEvidence
}

/**
 * O estado inicial de CADA fase: banco como as migrations o deixaram, e as
 * filas do Prontuário e da Farmácia vazias.
 *
 * As duas metades são obrigatórias. Uma mensagem sobrando de uma fase anterior
 * seria processada pela seguinte, e o relatório mudaria sem nada no código ter
 * mudado — a mesma classe de instabilidade que o `git diff --exit-code` do CI
 * existe para pegar, mas vinda de um lugar que o diff não alcança.
 */
async function resetWorld(
  environment: Environment,
  broker: BrokerSession,
  queues: readonly string[],
): Promise<{ readonly reset: Awaited<ReturnType<typeof resetToSeed>>; readonly purged: number }> {
  let purged = 0
  for (const queue of queues) purged += await broker.purge(queue)
  const reset = await resetToSeed(environment)
  return { reset, purged }
}

export async function measurePatientHistory(
  environment: Environment = localEnvironment(),
): Promise<PatientHistoryResults> {
  // DUAS FILAS, E O LABORATÓRIO NÃO TEM UMA. A Fase 2 tirou a sequência de
  // dentro do Prontuário: cada serviço da saga passou a ter a fila das reações
  // DELE. O Laboratório não está na saga e não tem fila nenhuma para purgar.
  const topology = { HOSPITAL_TOPOLOGY_PREFIX: BENCHMARK_TOPOLOGY_PREFIX }
  const queues = [ehrSagaQueue(topology), pharmacySagaQueue(topology)]
  const services = await startServices()
  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    BENCHMARK_TOPOLOGY_PREFIX,
  )
  try {
    // ── FASE A — a linha de base: fan-out sobre um histórico já assentado.
    const { reset: resetReport } = await resetWorld(environment, broker, queues)
    const issued = await issue(services)
    const forwardPath = await settle(services)
    const baseline = await fanOutPatientHistory(endpointsOf(services), SUBJECT_PATIENT)
    const truth = await groundTruth(environment)
    const deniedJoin = await measureDeniedJoin(environment)

    const composed = flatten(baseline.prescriptions, baseline.exams)
    const fanOut: FanOutMeasurement = {
      available: true,
      // MEDIDO NA FASE C, abaixo, matando um processo de cada vez. O número é
      // preenchido no fim; aqui ele é o que a fase C mediu.
      servicesThatMustBeUp: FAN_OUT_SERVICES.length,
      serviceNames: [...FAN_OUT_SERVICES],
      requests: baseline.calls.length,
      waves: waveCountOf(baseline.calls),
      requestsOnTheLongestChain: longestChainOf(baseline.calls),
      requestsThatCanShareAWave: widestWaveOf(baseline.calls),
      callsByWave: callsByWave(baseline.calls),
      whatOverlapsAndWhatCannot:
        'the laboratory knows what a patient is, so its call does not wait for anybody; the ' +
        'pharmacy does not, so its call cannot start before the EHR answers with the list of ' +
        'prescription ids. Three requests, two waves',
      responseBytes: responseBytesOf(baseline.calls),
      requestTargetBytes: requestTargetBytesOf(baseline.calls),
      bytesCounted: 'response bodies as received, and request targets (path and query string)',
      bytesNotCounted:
        'HTTP headers, TCP framing, and everything the harness does — the counted numbers are ' +
        'cross-checked against the content-length each server declared',
      calls: baseline.calls,
      answer: { prescriptions: baseline.prescriptions, exams: baseline.exams },
      sameDataGuard: {
        comparedAgainst:
          'the privileged cross-schema query, which is the one the fan-out exists to replace',
        agrees: sameAnswer(composed, truth),
        entryIds: composed.map((entry) => entry.entryId),
      },
    }

    // O BENCHMARK RECUSA PUBLICAR quando o guarda discorda, em vez de gravar
    // `agrees: false` e seguir em frente. É o `sameDataGuard` do benchmark de
    // idas e voltas do irmão, e a razão é a mesma: uma estratégia que responde
    // MENOS que a outra parece mais barata, e um artefato que publicasse a
    // discordância como um campo deixaria o leitor comparar duas respostas
    // diferentes como se fossem a mesma.
    if (!fanOut.sameDataGuard.agrees) {
      throw new Error(
        'the fan-out and the privileged query do not answer the same question:\n' +
          `  fan-out: ${JSON.stringify(composed)}\n` +
          `  SQL:     ${JSON.stringify(truth)}\n` +
          'Nothing is published. Comparing two different answers as if they were one is how a ' +
          'strategy wins by answering less.',
      )
    }

    // ── FASE B — a leitura rasgada, forçada por barreira.
    await resetWorld(environment, broker, queues)
    const tornIssued = await issue(services)
    const before = (await groundTruth(environment)).find(
      (entry) => entry.entryId === tornIssued.prescriptionId,
    )
    if (before === undefined) throw new Error('the issued prescription is not in the database')

    const torn = await fanOutPatientHistory(endpointsOf(services), SUBJECT_PATIENT, {
      betweenWaves: async () => void (await settle(services)),
    })
    const after = (await groundTruth(environment)).find(
      (entry) => entry.entryId === tornIssued.prescriptionId,
    )
    if (after === undefined) throw new Error('the issued prescription vanished from the database')

    const tornEntry = torn.prescriptions.find(
      (entry) => entry.prescriptionId === tornIssued.prescriptionId,
    )
    if (tornEntry === undefined) throw new Error('the fan-out did not report the issued prescription')

    const controlEntry = baseline.prescriptions.find(
      (entry) => entry.prescriptionId === issued.prescriptionId,
    )
    if (controlEntry === undefined) throw new Error('the baseline did not report the prescription')

    const tornRead: TornReadEvidence = {
      howItWasForced:
        'an explicit barrier between the two waves of the fan-out, awaited to completion — not a ' +
        'race. A demonstration that depends on winning a race is one that sometimes does not happen',
      interleavedWrite:
        'the forward path of the issued prescription ran to completion: stock reserved, ' +
        'dispensation confirmed, prescription marked fulfilled',
      observed: {
        prescriptionId: tornEntry.prescriptionId,
        statusReportedByTheEhr: tornEntry.status,
        dispensationReportedByThePharmacy: tornEntry.dispensationId,
      },
      databaseBeforeTheWrite: before,
      databaseAfterTheWrite: after,
      // O ponto inteiro: o par observado não é nem o estado anterior nem o
      // posterior. É um estado que o banco nunca teve.
      theObservedCombinationWasNeverInTheDatabase:
        !(tornEntry.status === before.status && tornEntry.dispensationId === before.linkedId) &&
        !(tornEntry.status === after.status && tornEntry.dispensationId === after.linkedId),
      control: {
        describedAs: 'the same fan-out with nothing written between the two waves',
        observed: {
          prescriptionId: controlEntry.prescriptionId,
          statusReportedByTheEhr: controlEntry.status,
          dispensationReportedByThePharmacy: controlEntry.dispensationId,
        },
        consistent: controlEntry.status === 'fulfilled' && controlEntry.dispensationId !== null,
      },
    }

    // DE NOVO: RECUSA PUBLICAR em vez de gravar um `false`.
    //
    // Se o resultado composto coincidisse com o estado anterior ou com o
    // posterior, não teria havido rasgo nenhum — a escrita teria caído fora da
    // janela, e o artefato estaria publicando uma NÃO-demonstração como se
    // fosse a demonstração. E se o controle não fosse consistente, o rasgo
    // poderia ser defeito da composição em vez de consequência do
    // interleaving. As duas condições são o que torna a evidência evidência.
    if (!tornRead.theObservedCombinationWasNeverInTheDatabase) {
      throw new Error(
        'the interleaved write did not tear the read: the fan-out returned a state the database ' +
          'did hold. Publishing this as the torn-read evidence would publish a demonstration ' +
          'that did not happen.',
      )
    }
    if (!tornRead.control.consistent) {
      throw new Error(
        'the control fan-out — the one with nothing written between the waves — came back ' +
          'inconsistent. The tear above would then be a defect of the composition rather than a ' +
          'consequence of the interleaving, and nothing is published.',
      )
    }

    // ── FASE C — a amplificação de falha, medida derrubando UM DE CADA VEZ.
    //
    // A ORDEM É A INVERSA DA ORDEM DAS RODADAS, e ela é obrigatória: morto o
    // Laboratório, a rodada 1 já falha e a chamada à Farmácia nunca sai — a
    // queda da Farmácia deixaria de ser observável. Matando da última rodada
    // para a primeira, cada queda é observada no seu próprio serviço.
    //
    // NINGUÉM É LEVANTADO DE VOLTA. Esta é a última fase por isso.
    await resetWorld(environment, broker, queues)
    await issue(services)
    await settle(services)
    const withEverythingUp = await fanOutPatientHistory(endpointsOf(services), SUBJECT_PATIENT)

    const outages: Outage[] = []
    for (const service of [...FAN_OUT_SERVICES].reverse()) {
      await services[service].stop()
      outages.push(await observeOutage(services, service))
    }

    const survived = outages.filter((outage) => outage.completed)
    if (survived.length > 0) {
      throw new Error(
        `the fan-out completed with ${survived.map((outage) => outage.killed).join(', ')} down. ` +
          'It would mean a call never happened, and the whole measurement of this artefact ' +
          'would be describing something else.',
      )
    }

    const serviceOutage: OutageEvidence = {
      describedAs:
        'the same fan-out, run once with every service up and then once after killing each ' +
        'service in turn, from the last wave to the first',
      withEveryServiceUp: {
        completed: true,
        prescriptions: withEverythingUp.prescriptions.length,
        exams: withEverythingUp.exams.length,
      },
      outages,
      // DERIVADO DA MEDIÇÃO, não escrito: quantos serviços, ao morrer,
      // quebraram a composição.
      servicesThatMustBeUp: outages.filter((outage) => !outage.completed).length,
    }

    return {
      $comment: [
        'O CUSTO DA AUTONOMIA DE DADOS, medido. Gerado por',
        'benchmark/patient-history/run.ts; nao edite a mao.',
        '',
        'Este arquivo e commitado TRES FASES ANTES da solucao. O CQRS chega na',
        'Fase 4; aqui ha o problema, com evidencia executavel, e nada que o',
        'resolva. Ver o README ao lado.',
        '',
        'A FASE 3 TROUXE O LABORATORIO, e todo numero daqui se moveu: a',
        'pergunta passou a incluir os exames do paciente, servicesThatMustBeUp',
        'foi de 2 para 3 (medido matando um processo de cada vez), o JOIN',
        'negado atravessa tres schemas e a faxina do banco custa mais uma',
        'conexao.',
        '',
        'DOIS CAMPOS FORAM SUBSTITUIDOS, e a troca esta declarada aqui porque',
        'mudar o significado de um campo mantendo o nome e a forma mais',
        'silenciosa de um artefato passar a mentir. sequentialRequests e',
        'parallelisableRequests descreviam uma CORRENTE de duas chamadas; com',
        'tres servicos a composicao e um GRAFO, e no lugar deles estao waves,',
        'requestsOnTheLongestChain, requestsThatCanShareAWave e callsByWave.',
        '',
        'Todo numero daqui sai de servidores de verdade, de um Postgres de',
        'verdade e de um broker de verdade. Nenhum relogio entra no arquivo:',
        'as respostas medidas carregam identificadores, estados e dias de',
        'calendario, e a unidade de toda contagem e discreta.',
      ],
      question:
        'the complete history of a patient: every prescription, and for each one whether the ' +
        'pharmacy dispensed it; and every exam, and for each one whether the laboratory ' +
        'reported it',
      fixture: {
        patientId: SUBJECT_PATIENT,
        resetConnectionsRequired: resetReport.connections,
        resetRoles: resetReport.roles,
        whyOneConnectionPerSchema:
          'no role may touch a schema that is not its own, so even cleaning the demonstration ' +
          'database costs one connection per schema',
        issuedPrescription: issued.prescriptionId,
        forwardPath,
      },
      strategies: { fan_out: { ...fanOut, servicesThatMustBeUp: serviceOutage.servicesThatMustBeUp } },
      comparison: {
        readModel: {
          available: false,
          arrivesInPhase: 4,
          note:
            'there is no second column yet. The read model is built in phase 4, and the fan-out ' +
            'is not deleted when it arrives: both strategies stay side by side in this file',
        },
      },
      deniedJoin,
      tornRead,
      serviceOutage,
    }
  } finally {
    await services.stopAll()
    // O banco fica como as migrations o deixaram e as filas ficam vazias.
    // Rodar o benchmark não pode ser um ato que muda o estado de quem roda
    // `yarn evidence:denied-join` depois.
    await resetWorld(environment, broker, queues)
    await broker.close()
  }
}

function callsByWave(
  calls: readonly MeasuredCall[],
): readonly { readonly wave: number; readonly services: readonly string[] }[] {
  const waves = [...new Set(calls.map((call) => call.wave))].sort((one, other) => one - other)
  return waves.map((wave) => ({
    wave,
    services: calls.filter((call) => call.wave === wave).map((call) => call.service),
  }))
}

/** Roda o fan-out com um serviço morto e descreve o que aconteceu. */
async function observeOutage(
  services: StartedServices,
  killed: FanOutService,
): Promise<Outage> {
  try {
    await fanOutPatientHistory(endpointsOf(services), SUBJECT_PATIENT)
    return { killed, completed: true, failedAtService: '', errorCode: '' }
  } catch (error) {
    if (error instanceof FanOutIncomplete) {
      return {
        killed,
        completed: false,
        failedAtService: error.failedAtService,
        errorCode: error.errorCode,
      }
    }
    throw error
  }
}
