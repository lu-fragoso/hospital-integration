// A MEDIÇÃO DO CUSTO DA AUTONOMIA DE DADOS — o artefato da §7.3.
//
// Ele é commitado NESTA FASE, três fases antes do CQRS que o resolve, e o
// README ao lado diz, naquele commit, que nada neste repositório o resolve
// ainda. A ordem no git é parte da demonstração: `git log --follow
// benchmark/patient-history/` prova que o problema foi publicado antes da
// solução.
//
// QUATRO EVIDÊNCIAS, e as duas primeiras são as que quase todo material pula:
//
//   1. O `JOIN` NÃO RODA. Não é "ficou mais difícil": o Postgres recusa com
//      `42501`, e a recusa é gravada DENTRO do JSON, não só num teste. O
//      controle — a mesma consulta por um papel que pode atravessar — é o que
//      transforma a recusa em evidência: a consulta é legítima, os dados estão
//      lá, e o que a impede é permissão.
//   2. LEITURA RASGADA, por interleaving DETERMINÍSTICO. Uma escrita cai entre
//      as duas leituras do fan-out, por barreira explícita e não por corrida,
//      e o resultado composto passa a descrever um estado que o banco NUNCA
//      TEVE. O controle, sem a escrita, é consistente.
//   3. REQUISIÇÕES E BYTES, contra os dois serviços de pé, com os bytes
//      conferidos por uma segunda medição independente (ver `fan-out.ts`).
//   4. SERVIÇOS QUE PRECISAM ESTAR DE PÉ, medido DERRUBANDO UM. É a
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
  requestTargetBytesOf,
  responseBytesOf,
  type ByteTotals,
  type ComposedPrescription,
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

/** O paciente da pergunta. Ele é do seed, e tem prescrição antes de o benchmark rodar. */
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
 * É a MESMA consulta que o `JOIN` negado faria. Não é coincidência: o fan-out
 * existe porque essa consulta não roda.
 */
export const GROUND_TRUTH_SQL =
  'SELECT p.id AS prescription_id, p.status, d.id AS dispensation_id ' +
  'FROM ehr.prescriptions p ' +
  'LEFT JOIN pharmacy.dispensations d ON d.prescription_id = p.id ' +
  'WHERE p.patient_id = $1 ' +
  'ORDER BY p.id'

interface GroundTruthRow {
  readonly prescription_id: string
  readonly status: 'pending' | 'fulfilled' | 'unfulfilled'
  readonly dispensation_id: string | null
}

export interface GroundTruthEntry {
  readonly prescriptionId: string
  readonly status: 'pending' | 'fulfilled' | 'unfulfilled'
  readonly dispensationId: string | null
}

async function groundTruth(environment: Environment): Promise<readonly GroundTruthEntry[]> {
  // Como ADMIN, que é o único papel deste banco autorizado a atravessar os
  // dois schemas. Nenhum serviço conecta assim; este medidor conecta porque o
  // seu trabalho é justamente mostrar o que a travessia custa.
  const client = await connectAs('admin', environment)
  try {
    const result = await client.query<GroundTruthRow>(GROUND_TRUTH_SQL, [SUBJECT_PATIENT])
    return result.rows.map((row) => ({
      prescriptionId: row.prescription_id,
      status: row.status,
      dispensationId: row.dispensation_id,
    }))
  } finally {
    await client.end()
  }
}

export interface DeniedJoinEvidence {
  readonly statement: string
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
        'the cross-service JOIN ran as ehr_app. The data boundary this repository demonstrates ' +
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
    connectedAs: identity,
    outcome: 'denied',
    sqlstate,
    messageRecorded: false,
    whyTheMessageIsNotRecorded:
      'the SQLSTATE is the contract; the message text changes with locale and server version, ' +
      'and an artifact that pinned it would break on a machine that speaks another language',
    control: {
      describedAs: 'the same statement, run by a role that may cross both schemas',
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
  /** Quantas vezes os dois serviços foram bombeados até nenhum ter trabalho. */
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
 * Por CHAMADA, nunca por espera: cada rodada bombeia os dois serviços e o laço
 * para quando nenhum dos dois publicou nem processou nada. Um `sleep` aqui
 * seria o começo de um benchmark que às vezes mede o estado errado.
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

export interface FanOutMeasurement {
  readonly available: true
  readonly servicesThatMustBeUp: number
  readonly serviceNames: readonly string[]
  readonly requests: number
  readonly sequentialRequests: number
  readonly parallelisableRequests: number
  readonly whyNothingIsParallelisable: string
  readonly responseBytes: ByteTotals
  readonly requestTargetBytes: ByteTotals
  readonly bytesCounted: string
  readonly bytesNotCounted: string
  readonly calls: readonly MeasuredCall[]
  readonly answer: readonly ComposedPrescription[]
  readonly sameDataGuard: {
    readonly comparedAgainst: string
    readonly agrees: boolean
    readonly prescriptionIds: readonly string[]
  }
}

function sameAnswer(
  composed: readonly ComposedPrescription[],
  truth: readonly GroundTruthEntry[],
): boolean {
  if (composed.length !== truth.length) return false
  return composed.every((entry, index) => {
    const expected = truth[index]
    return (
      expected !== undefined &&
      entry.prescriptionId === expected.prescriptionId &&
      entry.status === expected.status &&
      entry.dispensationId === expected.dispensationId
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

export interface OutageEvidence {
  readonly describedAs: string
  readonly withEveryServiceUp: { readonly completed: boolean; readonly prescriptions: number }
  readonly withThePharmacyDown: {
    readonly completed: boolean
    readonly failedAtService: string
    readonly errorCode: string
  }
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
 * filas dos dois serviços vazias.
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
  // DUAS FILAS AGORA, E A SEGUNDA E A DA FARMACIA. A Fase 2 tirou a sequencia
  // de dentro do Prontuario: cada servico passou a ter a fila das reacoes
  // DELE, e uma medicao que purgasse so uma comecaria da sobra da outra.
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
    const baseline = await fanOutPatientHistory(
      services.ehr.baseUrl,
      services.pharmacy.baseUrl,
      SUBJECT_PATIENT,
    )
    const truth = await groundTruth(environment)
    const deniedJoin = await measureDeniedJoin(environment)

    const fanOut: FanOutMeasurement = {
      available: true,
      servicesThatMustBeUp: 2,
      serviceNames: ['ehr', 'pharmacy'],
      requests: baseline.calls.length,
      sequentialRequests: baseline.calls.length,
      parallelisableRequests: 0,
      whyNothingIsParallelisable:
        'the pharmacy has no notion of a patient, so the list of prescription ids can only come ' +
        'from the EHR; the second call cannot start before the first one answers',
      responseBytes: responseBytesOf(baseline.calls),
      requestTargetBytes: requestTargetBytesOf(baseline.calls),
      bytesCounted: 'response bodies as received, and request targets (path and query string)',
      bytesNotCounted:
        'HTTP headers, TCP framing, and everything the harness does — the counted numbers are ' +
        'cross-checked against the content-length each server declared',
      calls: baseline.calls,
      answer: baseline.prescriptions,
      sameDataGuard: {
        comparedAgainst:
          'the privileged cross-schema JOIN, which is the query the fan-out exists to replace',
        agrees: sameAnswer(baseline.prescriptions, truth),
        prescriptionIds: baseline.prescriptions.map((entry) => entry.prescriptionId),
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
        'the fan-out and the privileged JOIN do not answer the same question:\n' +
          `  fan-out: ${JSON.stringify(baseline.prescriptions)}\n` +
          `  JOIN:    ${JSON.stringify(truth)}\n` +
          'Nothing is published. Comparing two different answers as if they were one is how a ' +
          'strategy wins by answering less.',
      )
    }

    // ── FASE B — a leitura rasgada, forçada por barreira.
    await resetWorld(environment, broker, queues)
    const tornIssued = await issue(services)
    const before = (await groundTruth(environment)).find(
      (entry) => entry.prescriptionId === tornIssued.prescriptionId,
    )
    if (before === undefined) throw new Error('the issued prescription is not in the database')

    const torn = await fanOutPatientHistory(
      services.ehr.baseUrl,
      services.pharmacy.baseUrl,
      SUBJECT_PATIENT,
      { betweenReads: async () => void (await settle(services)) },
    )
    const after = (await groundTruth(environment)).find(
      (entry) => entry.prescriptionId === tornIssued.prescriptionId,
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
        'an explicit barrier between the two reads of the fan-out, awaited to completion — not a ' +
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
        !(tornEntry.status === before.status && tornEntry.dispensationId === before.dispensationId) &&
        !(tornEntry.status === after.status && tornEntry.dispensationId === after.dispensationId),
      control: {
        describedAs: 'the same fan-out with nothing written between the two reads',
        observed: {
          prescriptionId: controlEntry.prescriptionId,
          statusReportedByTheEhr: controlEntry.status,
          dispensationReportedByThePharmacy: controlEntry.dispensationId,
        },
        consistent:
          controlEntry.status === 'fulfilled' && controlEntry.dispensationId !== null,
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
        'the control fan-out — the one with nothing written between the reads — came back ' +
          'inconsistent. The tear above would then be a defect of the composition rather than a ' +
          'consequence of the interleaving, and nothing is published.',
      )
    }

    // ── FASE C — a amplificação de falha, medida derrubando um serviço.
    await resetWorld(environment, broker, queues)
    await issue(services)
    await settle(services)
    const withEverythingUp = await fanOutPatientHistory(
      services.ehr.baseUrl,
      services.pharmacy.baseUrl,
      SUBJECT_PATIENT,
    )
    await services.pharmacy.stop()
    let errorCode = ''
    let completed = true
    try {
      await fanOutPatientHistory(services.ehr.baseUrl, services.pharmacy.baseUrl, SUBJECT_PATIENT)
    } catch (error) {
      completed = false
      const cause = (error as { cause?: { code?: unknown } }).cause
      const code = cause?.code
      errorCode = typeof code === 'string' ? code : 'UNKNOWN'
    }
    if (completed) {
      throw new Error(
        'the fan-out completed with the pharmacy down. It would mean the second call never ' +
          'happened, and the whole measurement of this artefact would be describing something else.',
      )
    }

    const serviceOutage: OutageEvidence = {
      describedAs:
        'the same fan-out, run once with both services up and once with the pharmacy process killed',
      withEveryServiceUp: {
        completed: true,
        prescriptions: withEverythingUp.prescriptions.length,
      },
      withThePharmacyDown: { completed: false, failedAtService: 'pharmacy', errorCode },
      servicesThatMustBeUp: 2,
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
        'Todo numero daqui sai de servidores de verdade, de um Postgres de',
        'verdade e de um broker de verdade. Nenhum relogio entra no arquivo:',
        'as respostas medidas carregam identificadores, estados e dias de',
        'calendario, e a unidade de toda contagem e discreta.',
      ],
      question:
        'the complete history of a patient: every prescription, and for each one whether the ' +
        'pharmacy dispensed it',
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
      strategies: { fan_out: fanOut },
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
    // O banco fica como as migrations o deixaram e a fila fica vazia. Rodar o
    // benchmark não pode ser um ato que muda o estado de quem roda
    // `yarn evidence:denied-join` depois.
    await resetWorld(environment, broker, queues)
    await broker.close()
  }
}
