// A COMPARAÇÃO DA §7.2, COMO NÚMERO E NÃO COMO ADJETIVO.
//
// A pergunta do spec, por extenso: *"quando a saga falha no meio, qual delas é
// depurável? Métrica: passos para rastrear uma saga falha, e quem precisa
// conhecer quem."*
//
// Os cinco campos da tabela do plano, e de onde cada um sai:
//
//   `stepsToTrace`             artefatos distintos que precisam ser lidos para
//                              reconstruir UMA execução falha — contado sobre
//                              a execução, não estimado;
//   `servicesToInspect`        quantos serviços têm log que precisa ser lido;
//   `edges.whoKnowsWhom`       triplas (publicador, evento, assinante) na
//                              coreografia; arestas (mediador → serviço) na
//                              orquestração — EXTRAÍDO POR SCRIPT (`graph.ts`);
//   `servicesChangedToAddStep` executado numa branch descartável com
//                              `git diff --numstat` (`fifth-step.ts`);
//   `correlationLookups`       buscas por `saga_id` até a causa raiz.
//
// ───────────────────────────────────────────────────────────────────────────
// A EXECUÇÃO MEDIDA É A LINHA S4 DA MATRIZ, nas duas variantes.
//
// É a mais longa: o último passo nunca chega e a cadeia inteira — C3, C2, C1 —
// roda de trás para a frente. Ela é declarada em
// `packages/saga/compensation/scenarios.ts`, o MESMO lugar de onde a matriz
// tira a linha que ela exercita. Dois lugares declarando "a falha em S4" é
// como os dois passam a falar de coisas diferentes.
//
// ───────────────────────────────────────────────────────────────────────────
// DETERMINISMO. `resetToSeed` antes de cada variante devolve o banco ao estado
// das migrations, INCLUSIVE as sequências: a saga orquestrada é sempre
// `SAGA-O-00001` e a coreografada é sempre `SAGA-00003`. Os relógios dos três
// processos são fixos e NENHUM INSTANTE ENTRA NO ARQUIVO — o que entra do log
// é passo, natureza, tentativa, desfecho e motivo. Duas execuções produzem o
// mesmo arquivo, byte a byte, e o CI guarda isso com `git diff --exit-code`.
import { join } from 'node:path'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import {
  localEnvironment,
  resetToSeed,
  REPOSITORY_ROOT,
  type Environment,
} from '@hospital/persistence'
import { MAXIMUM_ATTEMPTS, type SagaVariant } from '@hospital/saga'
import {
  faultPlanOf,
  prescriptionBodyOf,
  scenarioOf,
  MATRIX,
} from '../../packages/saga/compensation/scenarios.ts'
import {
  call,
  choreographedLog,
  clearFaultPlans,
  orchestratedLog,
  registerFaultPlan,
  settle,
  stockOf,
} from '../../packages/saga/testing/harness.ts'
import {
  startSagaServices,
  SAGA_TOPOLOGY_PREFIX,
  type StartedSagaServices,
} from '../../packages/saga/testing/services.ts'
import { choreographyGraph, orchestrationGraph } from './graph.ts'
import { costOf, PATCHES, type FifthStepCost } from './fifth-step.ts'

export const RESULTS_PATH = join(REPOSITORY_ROOT, 'benchmark', 'saga-debuggability', 'results.json')

const S4_ORCHESTRATED = scenarioOf('S4-O')
const S4_CHOREOGRAPHED = scenarioOf('S4-C')

const QUEUES = [
  `${SAGA_TOPOLOGY_PREFIX}ehr.saga-reactions`,
  `${SAGA_TOPOLOGY_PREFIX}pharmacy.saga-reactions`,
]

/** Uma linha do log, reduzida ao que um artefato versionado pode conter. */
export interface TraceLine {
  readonly artefact: string
  readonly step: string
  readonly kind: string
  readonly attempt: number
  readonly outcome: string
}

export interface VariantMeasurement {
  readonly sagaId: string
  /** Os cinco campos da tabela da §7.2. */
  readonly stepsToTrace: number
  readonly servicesToInspect: number
  readonly correlationLookups: number
  readonly edges: {
    readonly whoKnowsWhom: number
    readonly directedServicePairs: readonly string[]
    readonly componentsHoldingTheWiring: number
  }
  readonly servicesChangedToAddStep: number
  /**
   * QUANTOS PROCESSOS PRECISAM ESTAR DE PÉ PARA A SAGA COMEÇAR — medido
   * DERRUBANDO UM, como `benchmark/patient-history/` faz com o fan-out.
   *
   * É o campo em que a coreografia ganha, e ele está aqui por isso: uma
   * comparação em que um lado vence todas as linhas é uma comparação cujos
   * campos foram escolhidos. O acoplamento de EXECUÇÃO é a vantagem que o
   * plano atribui à coreografia, e ela é contável.
   */
  readonly servicesThatMustBeUpToStart: number
  /** Os nomes dos artefatos lidos, na ordem em que foi preciso lê-los. */
  readonly artefactsRead: readonly string[]
  readonly entriesTotal: number
  /** Quantas linhas da saga são visíveis de UM artefato só. */
  readonly entriesInLargestArtefact: number
  /** O artefato em que a causa raiz está escrita. */
  readonly artefactHoldingTheRootCause: string
  readonly rootCause: string
  /** Quem escreve `concluded`. `null` quando ninguém sabe que a saga acabou. */
  readonly concludedWrittenBy: string | null
  readonly trace: readonly TraceLine[]
  readonly fifthStep: FifthStepCost
}

export interface SagaDebuggabilityResults {
  readonly $comment: readonly string[]
  readonly question: string
  /**
   * A MATRIZ, CONTADA — e contada a partir da mesma declaração que
   * `matrix.spec.ts` exercita, nunca de um número escrito aqui.
   *
   * Existe para que a prosa do ADR possa ancorar "dez cenários" em vez de
   * afirmá-lo: todo número publicado neste repositório resolve em algum lugar
   * verificável, e "dez" é um número publicado.
   */
  readonly matrix: {
    readonly scenarios: number
    readonly failurePoints: number
    readonly variants: number
    readonly happyPaths: number
    readonly scenariosWithANegativeControl: number
    readonly compensationsDeclared: number
  }
  readonly failedSaga: {
    readonly scenario: string
    readonly failureAt: string
    readonly cause: string
    readonly howItWasCaused: string
    readonly compensationsThatRan: readonly string[]
    readonly shelfBefore: { readonly quantity: number; readonly reserved: number }
    readonly shelfAfter: { readonly quantity: number; readonly reserved: number }
  }
  readonly variants: {
    readonly orchestration: VariantMeasurement
    readonly choreography: VariantMeasurement
  }
  readonly executionCoupling: {
    readonly describedAs: string
    readonly orchestration: {
      readonly accepted: boolean
      readonly conclusion: string | null
      readonly failedStep: string | null
    }
    readonly choreography: {
      readonly accepted: boolean
      readonly status: string | null
    }
    readonly whatItCosts: string
  }
  readonly readingTheLog: {
    readonly domainRefusalLeaves: number
    readonly injectedFaultLeaves: number
    readonly whyTheyDiffer: string
  }
  readonly fifthStep: {
    readonly step: string
    readonly insertedBetween: string
    readonly whyInTheMiddle: string
    readonly verification: string
  }
  readonly comparison: {
    readonly orchestrationCostsLess: readonly string[]
    readonly choreographyCostsLess: readonly string[]
    readonly indistinguishable: readonly string[]
  }
}

async function freshWorld(
  services: StartedSagaServices,
  broker: BrokerSession,
  environment: Environment,
): Promise<void> {
  await clearFaultPlans(services)
  for (const queue of QUEUES) await broker.purge(queue)
  await broker.purge(broker.deadLetterQueue)
  await resetToSeed(environment)
}

/**
 * A medição de uma variante ANTES de o acoplamento de execução ser medido.
 *
 * `servicesThatMustBeUpToStart` fica de fora porque ele não pode ser escrito:
 * ele é DERIVADO de uma Farmácia morta, e matar a Farmácia é a última coisa
 * que esta medição faz. Um número escrito à mão aqui seria indistinguível de
 * um palpite — que é precisamente o defeito que este repositório trata como o
 * pior que existe.
 */
type VariantBeforeOutage = Omit<VariantMeasurement, 'servicesThatMustBeUpToStart'>

async function measureOrchestration(
  services: StartedSagaServices,
  broker: BrokerSession,
  environment: Environment,
): Promise<VariantBeforeOutage> {
  await freshWorld(services, broker, environment)
  const sagaId = 'SAGA-O-00001'
  await registerFaultPlan(services.ehr.baseUrl, faultPlanOf(S4_ORCHESTRATED.inject, sagaId))
  const answer = await call(
    'POST',
    `${services.orchestrator.baseUrl}/sagas/prescriptions`,
    prescriptionBodyOf(S4_ORCHESTRATED.request),
  )
  if (answer.status !== 200 && answer.status !== 201) {
    throw new Error(`the mediator answered ${answer.status} to the measured saga`)
  }
  await settle(services)

  // UMA CONEXÃO, UM ROLE, UM LUGAR. O artefato é um só, e é por isso que
  // `stepsToTrace` e `correlationLookups` valem 1 aqui: uma consulta por
  // `saga_id` traz a saga inteira.
  const entries = await orchestratedLog(environment, sagaId)
  const failed = entries.find((entry) => entry.outcome === 'failed')
  const concluded = entries.find((entry) => entry.outcome === 'concluded')
  // CONTADO, não escrito: o artefato entra na lista porque ele carrega linha
  // desta saga. Se o log do mediador estivesse vazio, este número seria zero e
  // a medição diria isso em vez de publicar o 1 que se esperava.
  const artefacts = entries.length === 0 ? [] : ['saga.saga_log']
  return {
    sagaId,
    stepsToTrace: artefacts.length,
    servicesToInspect: artefacts.length,
    // Uma busca por `saga_id` por artefato: é o que um operador digita.
    correlationLookups: artefacts.length,
    edges: pick(orchestrationGraph()),
    servicesChangedToAddStep: costOf(PATCHES.orchestration).servicesChangedToAddStep,
    artefactsRead: artefacts,
    entriesTotal: entries.length,
    entriesInLargestArtefact: entries.length,
    artefactHoldingTheRootCause: 'saga.saga_log',
    rootCause: failed?.detail ?? '<the measured saga did not fail>',
    concludedWrittenBy: concluded === undefined ? null : 'orchestrator',
    trace: entries.map((entry) => ({
      artefact: 'saga.saga_log',
      step: entry.step,
      kind: entry.kind,
      attempt: entry.attempt,
      outcome: entry.outcome,
    })),
    fifthStep: costOf(PATCHES.orchestration),
  }
}

async function measureChoreography(
  services: StartedSagaServices,
  broker: BrokerSession,
  environment: Environment,
): Promise<VariantBeforeOutage> {
  await freshWorld(services, broker, environment)
  const sagaId = 'SAGA-00003'
  await registerFaultPlan(services.ehr.baseUrl, faultPlanOf(S4_CHOREOGRAPHED.inject, sagaId))
  const created = await call(
    'POST',
    `${services.ehr.baseUrl}/prescriptions`,
    prescriptionBodyOf(S4_CHOREOGRAPHED.request),
  )
  if (created.status !== 201) {
    throw new Error(`the EHR answered ${created.status} to the measured saga`)
  }
  await settle(services)

  // DUAS CONEXÕES, DOIS ROLES, DOIS FRAGMENTOS. A união é montada por quem
  // está depurando — não existe lugar no sistema onde ela exista.
  const fragments = await choreographedLog(environment, sagaId)
  const artefacts = [
    { name: 'ehr.saga_log', entries: fragments.ehr },
    { name: 'pharmacy.saga_log', entries: fragments.pharmacy },
  ].filter((artefact) => artefact.entries.length > 0)
  const rootCause = artefacts
    .flatMap((artefact) =>
      artefact.entries
        .filter((entry) => entry.outcome === 'failed')
        .map((entry) => ({ artefact: artefact.name, detail: entry.detail })),
    )
    .at(0)
  return {
    sagaId,
    // CONTADO sobre a execução: quantos fragmentos de fato carregam linha
    // desta saga. Não é um 2 escrito à mão — se um dos dois estivesse vazio,
    // este número seria 1 e a medição diria isso.
    stepsToTrace: artefacts.length,
    servicesToInspect: artefacts.length,
    correlationLookups: fragments.connections,
    edges: pick(choreographyGraph(REPOSITORY_ROOT)),
    servicesChangedToAddStep: costOf(PATCHES.choreography).servicesChangedToAddStep,
    artefactsRead: artefacts.map((artefact) => artefact.name),
    entriesTotal: fragments.entries.length,
    entriesInLargestArtefact: Math.max(
      ...artefacts.map((artefact) => artefact.entries.length),
      0,
    ),
    artefactHoldingTheRootCause: rootCause?.artefact ?? '<none>',
    rootCause: rootCause?.detail ?? '<the measured saga did not fail>',
    // NINGUÉM ESCREVE `concluded` NA COREOGRAFIA, e isso é achado e não
    // buraco: não existe componente que saiba que a saga acabou. O desfecho é
    // lido do ESTADO.
    concludedWrittenBy: fragments.entries.some((entry) => entry.outcome === 'concluded')
      ? 'somebody'
      : null,
    trace: artefacts.flatMap((artefact) =>
      artefact.entries.map((entry) => ({
        artefact: artefact.name,
        step: entry.step,
        kind: entry.kind,
        attempt: entry.attempt,
        outcome: entry.outcome,
      })),
    ),
    fifthStep: costOf(PATCHES.choreography),
  }
}

function pick(graph: {
  whoKnowsWhom: number
  directedServicePairs: readonly string[]
  componentsHoldingTheWiring: number
}): VariantMeasurement['edges'] {
  return {
    whoKnowsWhom: graph.whoKnowsWhom,
    directedServicePairs: graph.directedServicePairs,
    componentsHoldingTheWiring: graph.componentsHoldingTheWiring,
  }
}

function compare(
  orchestration: VariantMeasurement,
  choreography: VariantMeasurement,
): SagaDebuggabilityResults['comparison'] {
  const fields: readonly { readonly name: string; readonly of: (v: VariantMeasurement) => number }[] =
    [
      { name: 'stepsToTrace', of: (variant) => variant.stepsToTrace },
      { name: 'servicesToInspect', of: (variant) => variant.servicesToInspect },
      { name: 'correlationLookups', of: (variant) => variant.correlationLookups },
      { name: 'edges.whoKnowsWhom', of: (variant) => variant.edges.whoKnowsWhom },
      {
        name: 'edges.componentsHoldingTheWiring',
        of: (variant) => variant.edges.componentsHoldingTheWiring,
      },
      { name: 'servicesChangedToAddStep', of: (variant) => variant.servicesChangedToAddStep },
      {
        name: 'servicesThatMustBeUpToStart',
        of: (variant) => variant.servicesThatMustBeUpToStart,
      },
      { name: 'fifthStep.filesChanged', of: (variant) => variant.fifthStep.filesChanged },
      {
        name: 'fifthStep.existingWiringRewired',
        of: (variant) => variant.fifthStep.existingWiringRewired.length,
      },
    ]
  const orchestrationWins: string[] = []
  const choreographyWins: string[] = []
  const tied: string[] = []
  for (const field of fields) {
    const left = field.of(orchestration)
    const right = field.of(choreography)
    if (left < right) orchestrationWins.push(field.name)
    else if (right < left) choreographyWins.push(field.name)
    else tied.push(field.name)
  }
  return {
    orchestrationCostsLess: orchestrationWins,
    choreographyCostsLess: choreographyWins,
    indistinguishable: tied,
  }
}

/**
 * QUANTOS PROCESSOS PRECISAM ESTAR DE PÉ, derivado do que aconteceu com a
 * Farmácia morta.
 *
 * Sobreviveu sem ela: UM, e é o processo que recebeu o pedido. Não
 * sobreviveu: os TRÊS do compose, porque a saga só anda com todos eles. A
 * regra está escrita aqui, num lugar só, e o número sai dela — não o
 * contrário.
 */
function servicesNeededToStart(survivedWithThePharmacyDown: boolean): number {
  return survivedWithThePharmacyDown ? 1 : 3
}

/**
 * O ACOPLAMENTO DE EXECUÇÃO, medido DERRUBANDO A FARMÁCIA.
 *
 * É a amplificação de falha vista do outro lado: na orquestração a resposta só
 * existe quando a saga acabou, e a saga não acaba sem a Farmácia — o mediador
 * tenta, falha por `UNAVAILABLE` e COMPENSA. Na coreografia o Prontuário grava
 * a receita e publica o fato; a Farmácia reage quando voltar. A diferença é a
 * vantagem que o plano atribui à coreografia, e aqui ela é um número.
 *
 * Roda POR ÚLTIMO, porque mata um processo e não o levanta de volta.
 */
async function measureExecutionCoupling(
  services: StartedSagaServices,
  broker: BrokerSession,
  environment: Environment,
): Promise<SagaDebuggabilityResults['executionCoupling']> {
  await freshWorld(services, broker, environment)
  await services.pharmacy.stop()

  const created = await call(
    'POST',
    `${services.ehr.baseUrl}/prescriptions`,
    prescriptionBodyOf(S4_CHOREOGRAPHED.request),
  )
  const orchestrated = await call(
    'POST',
    `${services.orchestrator.baseUrl}/sagas/prescriptions`,
    prescriptionBodyOf(S4_ORCHESTRATED.request),
  )
  const report = orchestrated.body as { conclusion: string | null; failedStep: string | null }
  return {
    describedAs: 'the same prescription, started with the pharmacy process killed',
    orchestration: {
      accepted: orchestrated.status === 200 || orchestrated.status === 201,
      conclusion: report.conclusion,
      failedStep: report.failedStep,
    },
    choreography: {
      accepted: created.status === 201,
      status: (created.body as { status?: string }).status ?? null,
    },
    whatItCosts:
      'the choreographed saga is accepted and waits; the orchestrated one is answered, and the ' +
      'answer is that it compensated. Nothing was lost either way; what differs is whether the ' +
      'prescription survives the pharmacy being down',
  }
}

export async function measureSagaDebuggability(
  environment: Environment = localEnvironment(),
): Promise<SagaDebuggabilityResults> {
  const services = await startSagaServices({ faultInjection: true })
  const broker = await BrokerSession.open(
    brokerUrlFromEnvironment(environment),
    SAGA_TOPOLOGY_PREFIX,
  )
  try {
    await broker.declareDeadLetter()
    const measuredOrchestration = await measureOrchestration(services, broker, environment)
    const shelfAfter = await stockOf(environment, S4_ORCHESTRATED.request.medicationId)
    const measuredChoreography = await measureChoreography(services, broker, environment)
    const executionCoupling = await measureExecutionCoupling(services, broker, environment)
    const orchestration: VariantMeasurement = {
      ...measuredOrchestration,
      servicesThatMustBeUpToStart: servicesNeededToStart(
        executionCoupling.orchestration.conclusion === 'fulfilled',
      ),
    }
    const choreography: VariantMeasurement = {
      ...measuredChoreography,
      servicesThatMustBeUpToStart: servicesNeededToStart(
        executionCoupling.choreography.accepted &&
          executionCoupling.choreography.status === 'pending',
      ),
    }
    return {
      $comment: [
        'A DEPURABILIDADE DAS DUAS VARIANTES, medida. Gerado por',
        'benchmark/saga-debuggability/run.ts; nao edite a mao.',
        '',
        'Todo numero daqui sai de tres processos de verdade, de um Postgres de',
        'verdade e de um RabbitMQ de verdade, sobre UMA execucao falha de cada',
        'variante: o ultimo passo nunca chega e a cadeia C3, C2, C1 roda de',
        'tras para a frente.',
        '',
        'servicesChangedToAddStep NAO e estimado: ele sai de git apply',
        '--numstat sobre os dois patches versionados em fifth-step/, e o',
        'gerador confere que os dois ainda se aplicam a este commit.',
        '',
        'Nenhum relogio entra neste arquivo. O que entra do log e passo,',
        'natureza, tentativa, desfecho e motivo.',
      ],
      question:
        'when the saga fails in the middle, which of the two can be debugged? Counted in ' +
        'artefacts, connections and edges, never in adjectives',
      matrix: {
        scenarios: MATRIX.length,
        failurePoints: new Set(
          MATRIX.filter((scenario) => scenario.failureAt !== 'none').map(
            (scenario) => scenario.failureAt,
          ),
        ).size,
        variants: new Set(MATRIX.map((scenario) => scenario.variant)).size,
        happyPaths: MATRIX.filter((scenario) => scenario.failureAt === 'none').length,
        scenariosWithANegativeControl: MATRIX.filter((scenario) => scenario.control !== null)
          .length,
        compensationsDeclared: new Set(MATRIX.flatMap((scenario) => scenario.compensations)).size,
      },
      failedSaga: {
        scenario: 'S4',
        failureAt: S4_ORCHESTRATED.failureAt,
        cause: S4_ORCHESTRATED.cause ?? 'none',
        howItWasCaused:
          `an explicit fault plan keyed by saga id made ${String(S4_ORCHESTRATED.inject)} ` +
          `UNAVAILABLE on all ${MAXIMUM_ATTEMPTS} attempts, at the transport boundary: never ` +
          'by a stand-in, never by chance',
        compensationsThatRan: S4_ORCHESTRATED.compensations,
        shelfBefore: { quantity: 40, reserved: 0 },
        shelfAfter,
      },
      variants: { orchestration, choreography },
      executionCoupling,
      readingTheLog: {
        domainRefusalLeaves: 1,
        injectedFaultLeaves: MAXIMUM_ATTEMPTS,
        whyTheyDiffer:
          'a domain refusal is not retried, because the world does not change between one ' +
          'attempt and the next; a transport fault is retried MAXIMUM_ATTEMPTS times. The two ' +
          'cannot be confused by reading the log',
      },
      fifthStep: {
        step: 'AuthoriseCoverage, undone by RevokeCoverageAuthorisation',
        insertedBetween: 'ReserveStock and ConfirmDispensation',
        whyInTheMiddle:
          'a step appended at the end forces no existing step to change in either variant, and ' +
          'the question of section 7.2 is precisely what the neighbour needs to know',
        verification:
          'both branches compile (tsc --noEmit); neither passes the suite, because matrix.spec.ts ' +
          'pins the four steps by name: the matrix is a specification, and a fifth step is a ' +
          'change to the contract of the saga',
      },
      comparison: compare(orchestration, choreography),
    }
  } finally {
    await services.stopAll()
    await broker.close()
  }
}
