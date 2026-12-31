// A MEDIÇÃO DO CUSTO DA AUTONOMIA DE DADOS — o artefato da §7.3.
//
// Ele é commitado NESTA FASE, três fases antes do CQRS que o resolve, e o
// README ao lado diz, naquele commit, que nada neste repositório o resolve
// ainda. A ordem no git é parte da demonstração: `git log --follow
// benchmark/patient-history/` prova que o problema foi publicado antes da
// solução.
//
// A FASE 4 TROUXE A SEGUNDA ESTRATÉGIA, e o artefato deixou de ser só o custo:
// ele passou a ter as DUAS COLUNAS lado a lado. O que mudou:
//
//   * `strategies` tem `fan_out` E `read_model`, e o `fan_out` NÃO foi
//     removido, não foi marcado como `skip` e continua medido em todas as
//     execuções. Um leitor que chegue no fim ainda roda o problema;
//   * o `sameDataGuard` passou a comparar as DUAS estratégias entre si, além
//     de cada uma contra a consulta privilegiada, e RECUSA PUBLICAR se as
//     respostas divergirem;
//   * duas seções novas, e são elas que impedem o CQRS de entrar como mágica:
//     `staleness`, que mostra o modelo ATRASADO logo depois da escrita e
//     convergindo só quando o consumidor é acionado, e `reprocessing`, que
//     reconstrói a projeção do zero e prova que o resultado é o mesmo;
//   * a fase das quedas ganhou a outra metade: com os TRÊS serviços mortos, o
//     modelo de leitura continua respondendo — e morre quando ELE morre.
//
// A FASE 3 TROUXE O TERCEIRO SERVIÇO, e todo número do fan-out se moveu:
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
// QUATRO EVIDÊNCIAS DO PROBLEMA, e as duas primeiras são as que quase todo
// material pula:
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
// E TRÊS EVIDÊNCIAS DA SOLUÇÃO, porque uma solução sem preço publicado é
// propaganda:
//
//   5. A MESMA PERGUNTA, UMA REQUISIÇÃO, UMA LEITURA. O número de leituras no
//      banco é CONTADO pelo driver — ver `apps/readmodel/src/service.ts` —, e
//      não afirmado pelo medidor.
//   6. O ATRASO, EM EVENTOS. Logo depois da escrita, `eventsBehind > 0` e o
//      modelo responde um estado ANTERIOR. Ele converge quando o consumidor é
//      acionado, e não antes. O medidor RECUSA PUBLICAR se o atraso for zero
//      antes de acionar: um CQRS sempre fresco é um CQRS atualizado dentro da
//      escrita.
//   7. O REPROCESSAMENTO. A projeção é esvaziada e reconstruída do journal, e
//      o resultado é o mesmo — inclusive uma linha envenenada, que nenhum
//      evento produz, NÃO sobrevive. Sem isso, CQRS é cache.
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
import {
  readModelRequestTargetBytes,
  readModelResponseBytes,
  readPatientHistory,
  ReadModelUnreachable,
  type ReadModelByteTotals,
  type ReadModelEntry,
} from './read-model.ts'
import { ehrSagaQueue } from '@hospital/ehr'
import { pharmacySagaQueue } from '@hospital/pharmacy'
import { readModelQueue } from '@hospital/readmodel'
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
 * Move o LADO DE ESCRITA até ele parar de ter o que fazer.
 *
 * Por CHAMADA, nunca por espera: cada rodada bombeia os três serviços e o laço
 * para quando nenhum deles publicou nem processou nada. Um `sleep` aqui seria
 * o começo de um benchmark que às vezes mede o estado errado.
 *
 * O LABORATÓRIO PASSOU A SER BOMBEADO NA FASE 4. A Fase 3 escrevia aqui que
 * ele não era, "e não é esquecimento: ele não tem outbox nem inbox" — e isso
 * deixou de ser verdade quando o modelo de leitura passou a precisar dos
 * exames. Ele publica e não consome, então o relatório dele traz `published` e
 * nunca `handled`; no caminho que este medidor exercita ele não publica nada,
 * porque nenhum exame é pedido aqui.
 *
 * O MODELO DE LEITURA **NÃO** É BOMBEADO AQUI, e esta ausência é a decisão
 * mais importante do arquivo. Se `settle` acionasse o consumidor da projeção,
 * o modelo estaria sempre fresco quando alguém olhasse, `eventsBehind` seria
 * sempre zero, e a prova de que a inconsistência existe viraria uma frase.
 * Quem aciona a projeção é `driveReadModel`, e cada chamada dele está no lugar
 * em que está de propósito.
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
    const laboratory = (await post(
      services.laboratory.baseUrl,
      '/internal/messaging/pump',
    )) as PumpBody
    for (const report of [ehr, pharmacy, laboratory]) {
      if (report.failed.length > 0) {
        throw new Error(`a message was refused while settling: ${JSON.stringify(report.failed)}`)
      }
      published.push(...report.published)
      handled.push(...report.handled)
    }
    const moved =
      ehr.published.length +
      ehr.handled.length +
      pharmacy.published.length +
      pharmacy.handled.length +
      laboratory.published.length +
      laboratory.handled.length
    if (moved === 0) return { drives: drive, published, handled }
  }
  throw new Error(
    'the write side never settled; a handler is producing the event that triggers it',
  )
}

/**
 * O ATRASO DA PROJEÇÃO, lido do próprio modelo de leitura.
 *
 * Duas contagens — profundidade da fila e distância entre a cabeça do journal
 * e a posição aplicada — e nenhum milissegundo. Ver
 * `apps/readmodel/src/service.ts`.
 */
interface ProjectionStatusBody {
  readonly projection: string
  readonly eventsBehind: number
  readonly queueDepth: number
  readonly journalHead: number
  readonly appliedPosition: number
  readonly whatThisCountDoesNotSee: string
}

async function projectionStatus(services: StartedServices): Promise<ProjectionStatusBody> {
  const response = await fetch(`${services.readmodel.baseUrl}/internal/projection/status`)
  const text = await response.text()
  if (!response.ok) throw new Error(`the projection status answered ${response.status}: ${text}`)
  return JSON.parse(text) as ProjectionStatusBody
}

interface DriveBody {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly rounds: number
  readonly projection: { readonly applied: number; readonly fromPosition: number; readonly toPosition: number }
}

export interface ProjectionDrive {
  /** Quantas vezes o consumidor foi acionado até não restar nada. */
  readonly drives: number
  /** `eventId` que entraram no journal. */
  readonly consumed: readonly string[]
  /** Quantas entradas do journal foram aplicadas à tabela de resposta. */
  readonly applied: number
}

/**
 * ACIONA O CONSUMIDOR DA PROJEÇÃO — e é um ATO, nunca um relógio.
 *
 * Esta função é a única coisa que faz o modelo de leitura convergir neste
 * repositório. Não há temporizador, não há `channel.consume` permanente, não
 * há `sleep`. É o que permite a `staleness` abaixo medir o atraso ANTES e
 * DEPOIS, com a certeza de que nada aconteceu no meio.
 */
async function driveReadModel(services: StartedServices): Promise<ProjectionDrive> {
  const consumed: string[] = []
  let applied = 0
  for (let drive = 1; drive <= 8; drive += 1) {
    const report = (await post(
      services.readmodel.baseUrl,
      '/internal/messaging/pump',
    )) as DriveBody
    if (report.failed.length > 0) {
      throw new Error(`the projection refused a message: ${JSON.stringify(report.failed)}`)
    }
    consumed.push(...report.handled)
    applied += report.projection.applied
    if (report.handled.length === 0 && report.projection.applied === 0) {
      return { drives: drive, consumed, applied }
    }
  }
  throw new Error('the projection never settled; a message is being redelivered forever')
}

/** Quantas consultas o driver do modelo de leitura executou desde a subida. */
async function readsSoFar(services: StartedServices): Promise<number> {
  const response = await fetch(`${services.readmodel.baseUrl}/internal/projection/reads`)
  const body = (await response.json()) as { readonly reads: number }
  return body.reads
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
 * A SEGUNDA ESTRATÉGIA, medida com a mesma régua.
 *
 * Os campos repetem os nomes do fan-out de propósito: `requests`, `waves`,
 * `servicesThatMustBeUp` e `sameDataGuard` significam a mesma coisa nos dois
 * lados, e é por isso que a comparação é uma comparação. O que ele tem a mais
 * é `readsToAnswer` — e o que ele tem a menos, `whatOverlapsAndWhatCannot`,
 * não tem: com uma chamada só não há nada para sobrepor, e o campo diz isso em
 * vez de desaparecer.
 */
export interface ReadModelMeasurement {
  readonly available: true
  readonly servicesThatMustBeUp: number
  readonly serviceNames: readonly string[]
  readonly requests: number
  readonly waves: number
  readonly requestsOnTheLongestChain: number
  readonly requestsThatCanShareAWave: number
  readonly callsByWave: readonly { readonly wave: number; readonly services: readonly string[] }[]
  readonly whatOverlapsAndWhatCannot: string
  /** Leituras no Postgres para responder. CONTADAS pelo driver, não afirmadas. */
  readonly readsToAnswer: number
  readonly howTheReadsAreCounted: string
  readonly responseBytes: ReadModelByteTotals
  readonly requestTargetBytes: ReadModelByteTotals
  readonly bytesCounted: string
  readonly bytesNotCounted: string
  readonly whyTheseBytesAreNotASaving: string
  readonly calls: readonly MeasuredCall[]
  readonly answer: { readonly entries: readonly ReadModelEntry[] }
  readonly sameDataGuard: {
    readonly comparedAgainst: string
    readonly agrees: boolean
    readonly agreesWithTheFanOut: boolean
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

/**
 * A resposta do modelo de leitura, achatada na MESMA forma.
 *
 * Ela já chega quase assim — a tabela de projeção É essa forma —, e a função
 * existe mesmo assim porque o `sameDataGuard` tem de comparar a MESMA
 * estrutura dos dois lados. Normalizar DENTRO do guarda seria o jeito mais
 * rápido de ele parar de pegar o que existe para pegar.
 */
export function flattenReadModel(
  entries: readonly ReadModelEntry[],
): readonly GroundTruthEntry[] {
  return [...entries]
    .map((entry) => ({
      kind: entry.kind,
      entryId: entry.entryId,
      status: entry.status,
      linkedId: entry.linkedId,
    }))
    .sort((one, other) =>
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
  /**
   * A OUTRA METADE DA MESMA MEDIÇÃO, e ela é o argumento inteiro do CQRS
   * nesta dimensão: com os TRÊS serviços de negócio mortos, o modelo de
   * leitura continua respondendo a pergunta inteira. Ele não fica CERTO —
   * fica ATRASADO, e o atraso está medido em `staleness`.
   */
  readonly readModel: {
    readonly describedAs: string
    readonly withTheThreeServicesDown: {
      readonly completed: boolean
      readonly entries: number
      readonly answerIsTheSameAsWithEverythingUp: boolean
    }
    readonly whenItIsItselfKilled: Outage
    readonly servicesThatMustBeUp: number
  }
}

/**
 * O ATRASO DO MODELO DE LEITURA — a coluna honesta do outro lado.
 *
 * O plano é explícito: "um teste assere que, logo após a escrita, o modelo
 * está ATRASADO (`eventsBehind > 0`) e converge só depois do consumidor ser
 * acionado explicitamente. Provar que a inconsistência existe é tão
 * obrigatório quanto provar que ela converge; um CQRS cuja leitura está sempre
 * fresca é um CQRS que está sendo atualizado dentro da escrita."
 *
 * A UNIDADE É O EVENTO, nunca o milissegundo — a mesma manobra de "O problema
 * do tempo" do plano do WebSocket. `eventsBehind` é profundidade de fila mais
 * distância de journal, e as duas são contagens.
 *
 * E HÁ UM ACHADO AQUI QUE NÃO ESTAVA NO ENUNCIADO: a resposta atrasada é um
 * estado que o banco TEVE. O fan-out, no mesmo instante, devolve um estado que
 * o banco NUNCA teve. As duas estratégias erram de formas diferentes, e a
 * diferença é publicável.
 */
export interface StalenessEvidence {
  readonly measuredIn: string
  readonly howTheWriteWasMade: string
  readonly beforeTheWrite: {
    readonly eventsBehind: number
    readonly entryIds: readonly string[]
  }
  readonly afterTheWriteBeforeDriving: {
    readonly eventsBehind: number
    readonly queueDepth: number
    readonly journalHead: number
    readonly appliedPosition: number
    readonly entryIds: readonly string[]
    readonly knowsTheNewPrescription: boolean
    readonly writeSideKnowsIt: boolean
    /** O achado: a resposta atrasada É um estado que o banco teve. */
    readonly staleAnswerIsAStateTheDatabaseHeld: boolean
  }
  readonly afterDrivingTheConsumer: {
    readonly drives: number
    readonly eventsConsumed: number
    readonly eventsApplied: number
    readonly eventsBehind: number
    readonly entryIds: readonly string[]
    readonly knowsTheNewPrescription: boolean
    readonly agreesWithThePrivilegedQuery: boolean
  }
  readonly whatThisCountDoesNotSee: string
}

/**
 * O REPROCESSAMENTO — e sem ele isto aqui é cache.
 *
 * `rowsAfterClear` é o campo que importa, e ele é medido DENTRO da transação
 * de reconstrução, depois do `DELETE` e antes da reaplicação. A armadilha que
 * o plano nomeia é um reprocessamento que reconstrói por cima das linhas que
 * nunca apagou: como a projeção é idempotente, o resultado seria idêntico e o
 * teste ficaria verde sem nada ter sido reconstruído.
 *
 * A LINHA ENVENENADA é a segunda metade da mesma defesa. Ela é escrita
 * diretamente na tabela de resposta, não existe evento nenhum que a produza, e
 * ela tem de DESAPARECER no reprocessamento. Uma reconstrução que apenas
 * reaplicasse por cima a deixaria lá.
 */
export interface ReprocessingEvidence {
  readonly describedAs: string
  readonly poisonRow: {
    readonly describedAs: string
    readonly entryId: string
    readonly presentBeforeTheRebuild: boolean
    readonly survivedTheRebuild: boolean
  }
  readonly rowsBefore: number
  /** Zero, e é asserido. Ver o comentário acima. */
  readonly rowsAfterClear: number
  readonly rowsAfterReplay: number
  readonly journalEntriesReplayed: number
  readonly answerBefore: readonly GroundTruthEntry[]
  readonly answerAfter: readonly GroundTruthEntry[]
  readonly identical: boolean
  readonly whatThisProves: string
  readonly whatThisDoesNotProve: string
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
  readonly strategies: {
    readonly fan_out: FanOutMeasurement
    readonly read_model: ReadModelMeasurement
  }
  readonly comparison: ComparisonTable
  readonly deniedJoin: DeniedJoinEvidence
  readonly tornRead: TornReadEvidence
  readonly staleness: StalenessEvidence
  readonly reprocessing: ReprocessingEvidence
  readonly serviceOutage: OutageEvidence
}

/**
 * AS DUAS COLUNAS, LADO A LADO — e com as ressalvas coladas.
 *
 * `comparable` existe porque nem toda linha desta tabela é uma comparação
 * honesta. Requisições, rodadas e serviços de pé medem a mesma coisa nos dois
 * lados; BYTES não medem: o fan-out carrega tudo o que os três serviços
 * devolvem (itens de prescrição, posologia, painel) e o modelo de leitura
 * carrega exatamente a resposta. Publicar a diferença de bytes como "economia"
 * repetiria o erro de prosa que o `api-styles-lab` cometeu duas vezes.
 */
export interface ComparisonRow {
  readonly field: string
  readonly fanOut: number | null
  readonly readModel: number | null
  readonly unit: string
  readonly comparable: boolean
  readonly note: string
}

export interface ComparisonTable {
  readonly sameQuestion: string
  readonly answeredIdentically: boolean
  readonly rows: readonly ComparisonRow[]
  readonly whatEachOneGetsWrong: string
  readonly theFanOutIsStillExecutable: string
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
  // TRÊS FILAS A PARTIR DA FASE 4, e o Laboratório continua sem uma. A Fase 2
  // tirou a sequência de dentro do Prontuário: cada serviço da saga passou a
  // ter a fila das reações DELE. O Laboratório publica e não consome, então
  // não tem fila; o modelo de leitura consome e não publica, então tem.
  const topology = { HOSPITAL_TOPOLOGY_PREFIX: BENCHMARK_TOPOLOGY_PREFIX }
  const queues = [ehrSagaQueue(topology), pharmacySagaQueue(topology), readModelQueue(topology)]
  const services = await startServices()
  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    BENCHMARK_TOPOLOGY_PREFIX,
  )
  try {
    // ── FASE A — a linha de base: as DUAS estratégias sobre um histórico já
    //    assentado, com a projeção QUIESCENTE.
    //
    // "Quiescente" é condição do `sameDataGuard`, e o plano a nomeia: as duas
    // estratégias respondem a mesma pergunta sobre o mesmo paciente, e a
    // comparação só significa alguma coisa se o modelo de leitura já tiver
    // aplicado tudo. Comparar com o modelo atrasado seria o guarda medindo o
    // atraso em vez da resposta — e o atraso tem seção própria, mais abaixo.
    const { reset: resetReport } = await resetWorld(environment, broker, queues)
    const issued = await issue(services)
    const forwardPath = await settle(services)
    const baselineDrive = await driveReadModel(services)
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

    // ── A SEGUNDA ESTRATÉGIA, sobre o mesmo estado e no mesmo instante.
    //
    // As leituras são contadas por DIFERENÇA em volta da chamada, e quem conta
    // é o Kysely dentro do processo do modelo de leitura — não este medidor.
    // Ver `apps/readmodel/src/service.ts`.
    const readsBefore = await readsSoFar(services)
    const readModelAnswer = await readPatientHistory(
      services.readmodel.baseUrl,
      SUBJECT_PATIENT,
    )
    const readsAfter = await readsSoFar(services)
    const quiescent = await projectionStatus(services)
    const projected = flattenReadModel(readModelAnswer.entries)

    const readModel: ReadModelMeasurement = {
      available: true,
      // MEDIDO NA FASE C, matando os três serviços e depois ele mesmo.
      servicesThatMustBeUp: 1,
      serviceNames: ['readmodel'],
      requests: readModelAnswer.calls.length,
      waves: waveCountOf(readModelAnswer.calls),
      requestsOnTheLongestChain: longestChainOf(readModelAnswer.calls),
      requestsThatCanShareAWave: widestWaveOf(readModelAnswer.calls),
      callsByWave: callsByWave(readModelAnswer.calls),
      whatOverlapsAndWhatCannot:
        'nothing overlaps and nothing waits: there is one call. The composition already ' +
        'happened — when the events arrived, not when the question was asked — and what the ' +
        'read model moves is not parallel work, it is work to another moment. The price of that ' +
        'move is the lag this same file publishes in events',
      readsToAnswer: readsAfter - readsBefore,
      howTheReadsAreCounted:
        'by difference around the call, on a counter the Kysely driver increments for every ' +
        'statement it executes inside the read model process — never by the harness counting ' +
        'what it believes happened',
      responseBytes: readModelResponseBytes(readModelAnswer.calls),
      requestTargetBytes: readModelRequestTargetBytes(readModelAnswer.calls),
      bytesCounted: 'response bodies as received, and request targets (path and query string)',
      bytesNotCounted:
        'HTTP headers, TCP framing, and everything the harness does — the counted numbers are ' +
        'cross-checked against the content-length each server declared',
      whyTheseBytesAreNotASaving:
        'the fan-out carries everything the three services return — prescription items, dosage, ' +
        'panel — and the read model carries exactly the answer. The two numbers measure ' +
        'different payloads, so the difference between them is NOT a saving of the strategy. ' +
        'What is comparable is requests, waves, services that must be up and reads',
      calls: readModelAnswer.calls,
      answer: { entries: readModelAnswer.entries },
      sameDataGuard: {
        comparedAgainst:
          'the privileged cross-schema query, and the fan-out — the same comparison the other ' +
          'strategy answers to, on the same flattened structure',
        agrees: sameAnswer(projected, truth),
        agreesWithTheFanOut: sameAnswer(projected, composed),
        entryIds: projected.map((entry) => entry.entryId),
      },
    }

    // O `sameDataGuard` DAS DUAS ESTRATÉGIAS — e ele RECUSA PUBLICAR, como o
    // do fan-out acima.
    //
    // A comparação é sobre a estrutura ACHATADA inteira: tipo, identificador,
    // estado e vínculo de cada entrada. Comparar só os conjuntos de
    // identificadores deixaria passar a divergência mais provável de todas —
    // uma projeção que conhece a prescrição e não conhece a dispensação dela —,
    // que é exatamente a diferença que este guarda existe para pegar.
    if (quiescent.eventsBehind !== 0) {
      throw new Error(
        `the read model was ${quiescent.eventsBehind} events behind while the sameDataGuard ran. ` +
          'The guard compares the two strategies with the projection QUIESCENT; running it ' +
          'behind would compare the lag instead of the answer, and the lag has its own section.',
      )
    }
    if (!readModel.sameDataGuard.agrees || !readModel.sameDataGuard.agreesWithTheFanOut) {
      throw new Error(
        'the two strategies do not answer the same question:' +
          `
  fan-out:    ${JSON.stringify(composed)}` +
          `
  read model: ${JSON.stringify(projected)}` +
          `
  SQL:        ${JSON.stringify(truth)}
` +
          'Nothing is published. Comparing two different answers as if they were one is how a ' +
          'strategy wins by answering less.',
      )
    }
    if (readModel.readsToAnswer !== 1) {
      throw new Error(
        `the read model answered with ${readModel.readsToAnswer} database reads, and the whole ` +
          'claim of this strategy is that it answers with one. Nothing is published.',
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

    // ── FASE B2 — O ATRASO DO MODELO DE LEITURA, em eventos.
    //
    // A ORDEM DOS PASSOS É A DEMONSTRAÇÃO INTEIRA, e inverter dois deles
    // destruiria a evidência:
    //
    //   1. reiniciar e levar TUDO a quiescência — inclusive a projeção;
    //   2. escrever, e bombear SÓ O LADO DE ESCRITA (os eventos vão para o
    //      broker e param na fila da projeção);
    //   3. OLHAR. É aqui que `eventsBehind > 0` e o modelo responde o estado
    //      anterior;
    //   4. acionar o consumidor;
    //   5. olhar de novo.
    //
    // Se o passo 4 acontecesse antes do 3 — e é o erro mais fácil deste
    // arquivo inteiro —, o modelo estaria fresco quando alguém olhasse,
    // `eventsBehind` seria zero e a inconsistência viraria uma frase sem
    // evidência. O medidor RECUSA PUBLICAR se isso acontecer.
    await resetWorld(environment, broker, queues)
    await settle(services)
    await driveReadModel(services)
    const quietBefore = await projectionStatus(services)
    const beforeWrite = flattenReadModel(
      (await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)).entries,
    )
    const truthBeforeWrite = await groundTruth(environment)

    const lagIssued = await issue(services)
    // SÓ O LADO DE ESCRITA. A projeção NÃO é acionada aqui, de propósito.
    await settle(services)

    const behind = await projectionStatus(services)
    const staleAnswer = flattenReadModel(
      (await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)).entries,
    )
    const writeSideNow = await fanOutPatientHistory(endpointsOf(services), SUBJECT_PATIENT)
    const writeSideFlat = flatten(writeSideNow.prescriptions, writeSideNow.exams)

    const drive = await driveReadModel(services)
    const caughtUp = await projectionStatus(services)
    const freshAnswer = flattenReadModel(
      (await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)).entries,
    )
    const truthAfter = await groundTruth(environment)

    const knows = (entries: readonly GroundTruthEntry[]): boolean =>
      entries.some((entry) => entry.entryId === lagIssued.prescriptionId)

    const staleness: StalenessEvidence = {
      measuredIn:
        'events, never milliseconds: queue depth plus the distance between the journal head and ' +
        'the applied position. Both are counts',
      howTheWriteWasMade:
        'a prescription issued through the EHR and driven to completion on the WRITE side only ' +
        '- the projection consumer was NOT driven between the write and the first look',
      beforeTheWrite: {
        eventsBehind: quietBefore.eventsBehind,
        entryIds: beforeWrite.map((entry) => entry.entryId),
      },
      afterTheWriteBeforeDriving: {
        eventsBehind: behind.eventsBehind,
        queueDepth: behind.queueDepth,
        journalHead: behind.journalHead,
        appliedPosition: behind.appliedPosition,
        entryIds: staleAnswer.map((entry) => entry.entryId),
        knowsTheNewPrescription: knows(staleAnswer),
        writeSideKnowsIt: knows(writeSideFlat),
        // O ACHADO. A resposta atrasada é o estado que o banco TINHA antes da
        // escrita — não uma mistura. O fan-out, no mesmo instante, devolve uma
        // combinação que o banco nunca teve (ver `tornRead`). As duas
        // estratégias erram de formas diferentes, e a diferença é publicável.
        staleAnswerIsAStateTheDatabaseHeld: sameAnswer(staleAnswer, truthBeforeWrite),
      },
      afterDrivingTheConsumer: {
        drives: drive.drives,
        eventsConsumed: drive.consumed.length,
        eventsApplied: drive.applied,
        eventsBehind: caughtUp.eventsBehind,
        entryIds: freshAnswer.map((entry) => entry.entryId),
        knowsTheNewPrescription: knows(freshAnswer),
        agreesWithThePrivilegedQuery: sameAnswer(freshAnswer, truthAfter),
      },
      whatThisCountDoesNotSee: behind.whatThisCountDoesNotSee,
    }

    // RECUSA PUBLICAR, e são quatro condições — cada uma corresponde a uma
    // forma de esta seção virar teatro.
    if (staleness.beforeTheWrite.eventsBehind !== 0) {
      throw new Error(
        'the projection was already behind before the write, so "it fell behind because of the ' +
          'write" would be an assertion about a state that was not the starting state.',
      )
    }
    if (staleness.afterTheWriteBeforeDriving.eventsBehind <= 0) {
      throw new Error(
        'the read model was NOT behind right after the write. Either something drove the ' +
          'consumer before the measurement looked, or the projection is being updated inside ' +
          'the write transaction - and in both cases a CQRS that is always consistent is one ' +
          'whose harness drives the consumer before looking. Nothing is published.',
      )
    }
    if (
      staleness.afterTheWriteBeforeDriving.knowsTheNewPrescription ||
      !staleness.afterTheWriteBeforeDriving.writeSideKnowsIt
    ) {
      throw new Error(
        'the lag is not observable in the ANSWER: either the stale read model already knew the ' +
          'new prescription, or the write side did not. A counter that says "behind" while both ' +
          'answers agree proves nothing.',
      )
    }
    if (
      staleness.afterDrivingTheConsumer.eventsBehind !== 0 ||
      !staleness.afterDrivingTheConsumer.knowsTheNewPrescription ||
      !staleness.afterDrivingTheConsumer.agreesWithThePrivilegedQuery
    ) {
      throw new Error(
        'the read model did NOT converge after the consumer was driven. Eventual consistency ' +
          'that never becomes consistent is just inconsistency, and nothing is published.',
      )
    }

    // ── FASE B3 — O REPROCESSAMENTO, e a linha envenenada.
    //
    // O estado de partida é o que a fase B2 deixou: a projeção em dia. A linha
    // envenenada é escrita DIRETO na tabela de resposta, como `readmodel_app`,
    // e nenhum evento do journal a produz. Depois da reconstrução ela tem de
    // ter sumido — e as linhas legítimas têm de voltar exatamente iguais.
    const poisonEntryId = 'PRE-00000'
    await insertPoisonRow(environment, poisonEntryId)
    const poisoned = flattenReadModel(
      (await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)).entries,
    )
    const answerBefore = freshAnswer
    const rebuildReport = await rebuildProjection(services)
    const afterRebuild = flattenReadModel(
      (await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)).entries,
    )

    const reprocessing: ReprocessingEvidence = {
      describedAs:
        'the projection emptied and rebuilt from its own journal, by the SAME function that ' +
        'applies an event arriving from the broker',
      poisonRow: {
        describedAs:
          'a row written straight into the answer table that no journal entry can produce. A ' +
          'rebuild that merely upserted over the existing rows would leave it there',
        entryId: poisonEntryId,
        presentBeforeTheRebuild: poisoned.some((entry) => entry.entryId === poisonEntryId),
        survivedTheRebuild: afterRebuild.some((entry) => entry.entryId === poisonEntryId),
      },
      rowsBefore: rebuildReport.rowsBefore,
      rowsAfterClear: rebuildReport.rowsAfterClear,
      rowsAfterReplay: rebuildReport.rowsAfterReplay,
      journalEntriesReplayed: rebuildReport.journalEntriesReplayed,
      answerBefore,
      answerAfter: afterRebuild,
      identical: sameAnswer(afterRebuild, answerBefore),
      whatThisProves:
        'the read model is DERIVED. Throw it away and the journal produces it again, row for ' +
        'row. This is the test that separates CQRS from a cache: a cache that loses its ' +
        'content has no way of rebuilding it',
      whatThisDoesNotProve:
        'it does not prove the journal itself can be lost and recovered. The journal is the ' +
        'read side own copy of the facts, and rebuilding WITHOUT it would require the three ' +
        'services to republish - which nothing in this repository does. Declared, not tested',
    }

    if (!reprocessing.poisonRow.presentBeforeTheRebuild) {
      throw new Error(
        'the poison row was not in the answer before the rebuild, so its disappearance would ' +
          'prove nothing. Nothing is published.',
      )
    }
    if (reprocessing.rowsAfterClear !== 0) {
      throw new Error(
        `the rebuild left ${reprocessing.rowsAfterClear} rows in the answer table before ` +
          'replaying. A rebuild that reapplies over rows it never cleared is idempotent and ' +
          'therefore GREEN for the wrong reason - it never rebuilt anything.',
      )
    }
    if (reprocessing.poisonRow.survivedTheRebuild || !reprocessing.identical) {
      throw new Error(
        'the rebuild did not reproduce the read model: either the poison row survived, or the ' +
          'legitimate rows came back different. Without this, CQRS is a cache.',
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
    // A PROJEÇÃO É LEVADA A QUIESCÊNCIA ANTES DAS QUEDAS, e tem de ser: o que
    // esta fase mede é a disponibilidade da RESPOSTA, não a convergência. Um
    // modelo de leitura atrasado que respondesse diferente com os serviços
    // mortos estaria mostrando o atraso — que já tem seção própria — em vez da
    // independência.
    await driveReadModel(services)
    const withEverythingUp = await fanOutPatientHistory(endpointsOf(services), SUBJECT_PATIENT)
    const readModelWithEverythingUp = flattenReadModel(
      (await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)).entries,
    )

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

    // ── A OUTRA METADE DA MESMA MEDIÇÃO, e é aqui que a autonomia de leitura
    //    vira número.
    //
    // Os TRÊS serviços estão mortos neste ponto — o laço acima os matou e não
    // levantou nenhum. O modelo de leitura continua de pé e continua
    // respondendo a pergunta INTEIRA, porque tudo o que ele sabe já chegou.
    // Depois ele é morto também, e aí a resposta acaba: um serviço, e é esse
    // o número.
    const readModelWithEverythingDown = await readPatientHistory(
      services.readmodel.baseUrl,
      SUBJECT_PATIENT,
    )
    const withEverythingDownFlat = flattenReadModel(readModelWithEverythingDown.entries)
    await services.readmodel.stop()
    const readModelOutage = await observeReadModelOutage(services)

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
      readModel: {
        describedAs:
          'the read model asked the same question with the three business services already ' +
          'dead, and then asked again after killing the read model itself',
        withTheThreeServicesDown: {
          completed: true,
          entries: withEverythingDownFlat.length,
          answerIsTheSameAsWithEverythingUp: sameAnswer(
            withEverythingDownFlat,
            readModelWithEverythingUp,
          ),
        },
        whenItIsItselfKilled: readModelOutage,
        servicesThatMustBeUp: readModelOutage.completed ? 0 : 1,
      },
    }

    if (!serviceOutage.readModel.withTheThreeServicesDown.answerIsTheSameAsWithEverythingUp) {
      throw new Error(
        'the read model answered something different with the three services down. The whole ' +
          'point of this column is that it does not need them to ANSWER — only to STAY FRESH, ' +
          'and freshness is measured in the staleness section. Nothing is published.',
      )
    }
    if (readModelOutage.completed) {
      throw new Error(
        'the read model answered with its own process killed, which means the measurement was ' +
          'not talking to the process it believes it was talking to. Nothing is published.',
      )
    }

    return {
      $comment: [
        'O CUSTO DA AUTONOMIA DE DADOS E A RESOLUCAO DELE, medidos lado a',
        'lado. Gerado por benchmark/patient-history/run.ts; nao edite a mao.',
        '',
        'Este arquivo nasceu TRES FASES ANTES da solucao, dizendo "este e o',
        'custo; nada neste repositorio o resolve ainda". A Fase 4 resolveu, e',
        'a frase saiu do README. O QUE NAO SAIU FOI A ESTRATEGIA fan_out: ela',
        'continua medida em toda execucao, nao foi removida e nao foi marcada',
        'como skip. O problema e a solucao ficam lado a lado.',
        '',
        'A FASE 4 ACRESCENTOU: strategies.read_model, com uma requisicao, uma',
        'rodada e UMA leitura no banco (contada pelo driver); staleness, que',
        'mostra o modelo ATRASADO logo depois da escrita e convergindo so',
        'quando o consumidor e acionado; reprocessing, que esvazia a projecao',
        'e a reconstroi do journal, com uma linha envenenada que nao',
        'sobrevive; e a outra metade das quedas — com os TRES servicos mortos,',
        'o modelo de leitura continua respondendo.',
        '',
        'UM CAMPO FOI SUBSTITUIDO NESTA FASE: comparison.readModel, que dizia',
        'available:false e nomeava a fase que traria a coluna, virou a propria',
        'tabela de comparacao. Ele descrevia uma ausencia que deixou de',
        'existir.',
        '',
        'A FASE 3 TROUXE O LABORATORIO, e todo numero do fan-out se moveu: a',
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
        'OS BYTES DAS DUAS COLUNAS NAO SAO COMPARAVEIS, e o campo',
        'comparison.rows diz isso em vez de deixar o leitor concluir sozinho:',
        'o fan-out carrega tudo o que os tres servicos devolvem e o modelo de',
        'leitura carrega exatamente a resposta.',
        '',
        'Todo numero daqui sai de servidores de verdade, de um Postgres de',
        'verdade e de um broker de verdade. Nenhum relogio entra no arquivo:',
        'as respostas medidas carregam identificadores, estados e dias de',
        'calendario, e a unidade de toda contagem e discreta — inclusive o',
        'atraso do modelo de leitura, que e contado em EVENTOS.',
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
      strategies: {
        fan_out: { ...fanOut, servicesThatMustBeUp: serviceOutage.servicesThatMustBeUp },
        read_model: {
          ...readModel,
          servicesThatMustBeUp: serviceOutage.readModel.servicesThatMustBeUp,
        },
      },
      comparison: {
        sameQuestion:
          'both strategies answer the question at the top of this file, about the same patient, ' +
          'and the sameDataGuard of each one refuses to publish if they do not agree with the ' +
          'privileged cross-schema query AND with each other',
        answeredIdentically: readModel.sameDataGuard.agreesWithTheFanOut,
        rows: [
          {
            field: 'requests',
            fanOut: fanOut.requests,
            readModel: readModel.requests,
            unit: 'HTTP requests',
            comparable: true,
            note: 'counted against servers that are up, in both columns',
          },
          {
            field: 'waves',
            fanOut: fanOut.waves,
            readModel: readModel.waves,
            unit: 'waves',
            comparable: true,
            note:
              'a wave is a dependency, not a latency. Two waves on the left means the pharmacy ' +
              'call cannot start before the EHR answers; one wave on the right means there is ' +
              'nothing to wait for, because the composition already happened',
          },
          {
            field: 'servicesThatMustBeUp',
            fanOut: serviceOutage.servicesThatMustBeUp,
            readModel: serviceOutage.readModel.servicesThatMustBeUp,
            unit: 'processes',
            comparable: true,
            note:
              'measured by killing processes, in both columns: three on the left, one on the ' +
              'right, and the right one answered with the other three already dead',
          },
          {
            field: 'databaseReadsToAnswer',
            fanOut: null,
            readModel: readModel.readsToAnswer,
            unit: 'SQL statements',
            comparable: false,
            note:
              'NOT MEASURED on the left. The three services are not instrumented, and counting ' +
              'their statements would mean changing the write side to make the read side look ' +
              'good. The right-hand number is counted by the Kysely driver inside the read ' +
              'model process',
          },
          {
            field: 'responseBytes',
            fanOut: fanOut.responseBytes.total,
            readModel: readModel.responseBytes.total,
            unit: 'bytes',
            comparable: false,
            note:
              'NOT A SAVING. The fan-out carries everything the three services return — items, ' +
              'dosage, panel — and the read model carries exactly the answer. The difference is ' +
              'a difference of payload, not of strategy, and publishing it as a win would ' +
              'repeat the prose mistake this project already made twice',
          },
          {
            field: 'eventsBehindRightAfterAWrite',
            fanOut: 0,
            readModel: staleness.afterTheWriteBeforeDriving.eventsBehind,
            unit: 'events',
            comparable: true,
            note:
              'the price of the right-hand column, and it is the honest one: the fan-out is ' +
              'never behind, and the read model is. It converges only when the consumer is ' +
              'driven',
          },
        ],
        whatEachOneGetsWrong:
          'they fail differently, and that is the finding. Between its two waves the fan-out ' +
          'returns a combination the database NEVER held (see tornRead); right after a write ' +
          'the read model returns a state the database DID hold, just not the latest one (see ' +
          'staleness.afterTheWriteBeforeDriving.staleAnswerIsAStateTheDatabaseHeld). Stale and ' +
          'consistent against fresh and torn',
        theFanOutIsStillExecutable:
          'yarn benchmark:patient-history runs BOTH strategies, on every run, and the fan-out ' +
          'is neither removed nor skipped. The problem and the solution stand side by side, ' +
          'which is the whole point of section 7.3',
      },
      deniedJoin,
      tornRead,
      staleness,
      reprocessing,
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

/**
 * A LINHA ENVENENADA — escrita direto na tabela de resposta, como `readmodel_app`.
 *
 * Nenhuma entrada do journal a produz, e é exatamente isso que ela testa: um
 * reprocessamento que reaplicasse por cima das linhas existentes, sem esvaziar
 * a tabela, a deixaria lá. Como a projeção é idempotente, o resultado seria
 * idêntico e o teste ficaria verde sem nada ter sido reconstruído — a
 * armadilha que o plano nomeia.
 *
 * `PRE-00000` não colide com nenhum identificador de sequência: as prescrições
 * começam em `PRE-00001`.
 */
async function insertPoisonRow(environment: Environment, entryId: string): Promise<void> {
  const client = await connectAs('readmodel_app', environment)
  try {
    await client.query(
      `INSERT INTO readmodel.patient_history (kind, entry_id, patient_id, status, linked_id)
       VALUES ('prescription', $1, $2, 'pending', NULL)`,
      [entryId, SUBJECT_PATIENT],
    )
  } finally {
    await client.end()
  }
}

interface RebuildBody {
  readonly rowsBefore: number
  readonly rowsAfterClear: number
  readonly rowsAfterReplay: number
  readonly journalEntriesReplayed: number
  readonly appliedPositionBefore: number
  readonly appliedPositionAfter: number
}

/**
 * Pede ao modelo de leitura que se reconstrua do journal.
 *
 * Pela rota interna e não por SQL daqui: o que esta seção mede é o CAMINHO DE
 * PRODUÇÃO da reconstrução. Um `DELETE` seguido de um replay escrito no
 * medidor provaria que o medidor sabe reconstruir uma projeção.
 */
async function rebuildProjection(services: StartedServices): Promise<RebuildBody> {
  return (await post(services.readmodel.baseUrl, '/internal/projection/rebuild')) as RebuildBody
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

/** Pergunta ao modelo de leitura com o processo DELE morto, e descreve o que aconteceu. */
async function observeReadModelOutage(services: StartedServices): Promise<Outage> {
  try {
    await readPatientHistory(services.readmodel.baseUrl, SUBJECT_PATIENT)
    return { killed: 'readmodel', completed: true, failedAtService: '', errorCode: '' }
  } catch (error) {
    if (error instanceof ReadModelUnreachable) {
      return {
        killed: 'readmodel',
        completed: false,
        failedAtService: 'readmodel',
        errorCode: error.errorCode,
      }
    }
    throw error
  }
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
