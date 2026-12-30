// A MATRIZ OBRIGATÓRIA DA §7.2 — 4 pontos de falha × 2 variantes + 2 caminhos
// felizes = DEZ cenários, contra três processos, um RabbitMQ e um Postgres de
// verdade.
//
// É a peça central do repositório, e é a coisa mais fácil de fingir que existe
// nele inteiro: "uma SAGA cujo caminho de compensação nunca executa é um
// desenho com testes de caminho feliz em volta". Então cada linha carrega as
// TRÊS asserções do plano, e a terceira é a que ninguém escreve:
//
//   1. O PASSO COMPENSADO EXECUTOU — lido do log de saga no Postgres, não de
//      um contador em memória. Sem ela, "a compensação funcionou" pode
//      significar "a saga nunca chegou lá", que é a primeira armadilha do
//      plano na sua versão local mais perigosa.
//   2. O EFEITO, COM VALOR LITERAL — `{ quantity: 40, reserved: 0 }`, nunca
//      `> 0`. Uma regressão que devolvesse o dobro à prateleira passa verde
//      numa desigualdade, e isso foi exercitado por mutação na fase anterior.
//   3. O CONTROLE NEGATIVO — o mesmo cenário com UMA variável trocada tem de
//      terminar em sucesso. Se os dois ramos produzirem o mesmo estado final,
//      o teste não mede nada, e `requireTheBranchChanged` faz a suíte falhar
//      dizendo exatamente isso.
//
// ───────────────────────────────────────────────────────────────────────────
// A FORMA DO ARQUIVO: DOIS MUNDOS, UM DE CADA VEZ.
//
// O primeiro `describe` sobe os três processos COM `HOSPITAL_FAULT_INJECTION`
// e roda os dez cenários mais os quatro controles de domínio — que são
// controles do mesmo mundo, porque a variável deles é um campo do pedido.
// O segundo sobe os MESMOS três binários SEM a variável de ambiente e roda os
// quatro controles de injeção, com o MESMO plano registrado. Uma variável de
// ambiente é a única diferença entre os dois mundos; se trocar o injetor por
// outra coisa não mudasse nada no caminho de produção, os dois mundos
// produziriam o mesmo estado final e nenhum dos dois estaria medindo nada.
//
// As portas são as mesmas nos dois, e por isso os mundos não coexistem: o
// `afterAll` do primeiro derruba os processos antes de o `beforeAll` do
// segundo subir os seus. `fileParallelism: false` no `vitest.config.ts` é o
// que garante que nenhum outro arquivo está usando o banco ao mesmo tempo.
//
// ───────────────────────────────────────────────────────────────────────────
// NENHUM `sleep`, NENHUMA DESIGUALDADE ONDE CABE LITERAL, NENHUM BARRAMENTO EM
// PROCESSO, NENHUMA INJEÇÃO PROBABILÍSTICA. As quatro proibições da fase. A
// terceira é imposta por `.dependency-cruiser.js`, não por este comentário.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import { localEnvironment, resetToSeed, type Environment } from '@hospital/persistence'
import { MAXIMUM_ATTEMPTS, type SagaVariant, type StepName } from '../context.ts'
import { serviceOf } from '../steps/catalogue.ts'
import {
  call,
  choreographedLog,
  clearFaultPlans,
  dispensationStatusOf,
  orchestratedLog,
  prescriptionCountOf,
  prescriptionOfSaga,
  registerFaultPlan,
  reservationStatusOf,
  settle,
  stockOf,
} from '../testing/harness.ts'
import {
  startSagaServices,
  SAGA_TOPOLOGY_PREFIX,
  type StartedSagaServices,
} from '../testing/services.ts'
import {
  expectedCompletions,
  failedStepOf,
  faultPlanOf,
  prescriptionBodyOf,
  MATRIX,
  type MatrixScenario,
  type NegativeControl,
  type ScenarioRequest,
  type StockState,
} from './scenarios.ts'

const environment: Environment = localEnvironment()

/** O primeiro identificador que cada alocador produz depois de `resetToSeed`. */
const FIRST: Readonly<Record<SagaVariant, string>> = {
  orchestration: 'SAGA-O-00001',
  choreography: 'SAGA-00003',
}

const QUEUES = [
  `${SAGA_TOPOLOGY_PREFIX}ehr.saga-reactions`,
  `${SAGA_TOPOLOGY_PREFIX}pharmacy.saga-reactions`,
]

/** O que um cenário DEIXOU no mundo, lido do banco depois que ele terminou. */
interface Observation {
  readonly sagaId: string | null
  readonly httpStatus: number
  readonly conclusion: string | null
  readonly reportedFailedStep: string | null
  readonly completedOrchestrated: readonly StepName[]
  readonly completedEhr: readonly StepName[]
  readonly completedPharmacy: readonly StepName[]
  readonly failedEntries: number
  readonly concludedEntries: number
  readonly logFragments: number
  readonly stock: StockState
  readonly prescription: string
  readonly reservation: string | null
  readonly dispensation: string | null
  readonly deadLettered: readonly string[]
  /** Quantas receitas o paciente do pedido tem. É assim que "nada foi criado" vira número. */
  readonly patientPrescriptions: number
}

/**
 * O estado final de um cenário, reduzido ao que um controle precisa comparar.
 *
 * É sobre ESTE valor que a terceira asserção trabalha: se o cenário e o
 * controle produzirem o mesmo, o ramo não mudou e o teste não mediu nada.
 */
function finalStateOf(observation: Observation): string {
  return JSON.stringify({
    stock: observation.stock,
    prescription: observation.prescription,
    reservation: observation.reservation,
    dispensation: observation.dispensation,
  })
}

let broker: BrokerSession
let services: StartedSagaServices

/** As observações dos dez, por id. Os controles leem daqui para comparar. */
const observed = new Map<string, Observation>()

function observationOf(id: string): Observation {
  const found = observed.get(id)
  if (found === undefined) {
    throw new Error(
      `scenario "${id}" left no observation. Its control cannot tell whether the branch changed, ` +
        'and a control that cannot tell is not a control.',
    )
  }
  return found
}

/**
 * Devolve o banco, as filas e o plano de falha ao estado inicial.
 *
 * ANTES de cada cenário e não depois: um cenário que herdasse o que o anterior
 * deixou passaria a depender da ordem dos testes, e a suíte começaria a falhar
 * de vez em quando. A fase anterior pagou essa lição — os specs de compensação
 * resetavam DEPOIS, e o primeiro cenário herdava o que a demonstração do
 * compose tivesse deixado.
 */
async function freshWorld(): Promise<void> {
  await clearFaultPlans(services)
  for (const queue of QUEUES) await broker.purge(queue)
  await broker.purge(broker.deadLetterQueue)
  await resetToSeed(environment)
}

interface RunOptions {
  readonly variant: SagaVariant
  readonly request: ScenarioRequest
  /** O passo a derrubar, e em qual processo o plano é registrado. */
  readonly inject: StepName | null
  readonly medicationWatched: string
}

async function run(options: RunOptions): Promise<Observation> {
  await freshWorld()

  const sagaId = FIRST[options.variant]
  if (options.inject !== null) {
    const owner = serviceOf(options.inject)
    const plan = faultPlanOf(options.inject, sagaId)
    const registered = await registerFaultPlan(services[owner].baseUrl, plan)
    // O plano é aceito nos DOIS mundos; o que muda é `enabled`. É por aqui que
    // um teste sabe em qual dos dois está, e é por isso que a rota não some
    // junto com a flag: um controle que diferisse em duas coisas não isolaria
    // nenhuma.
    expect(registered).toEqual({ enabled: services.faultInjection, registered: MAXIMUM_ATTEMPTS })
  }

  const body = prescriptionBodyOf(options.request)
  let httpStatus: number
  let conclusion: string | null = null
  let reportedFailedStep: string | null = null
  let startedSagaId: string | null = null
  let deadLettered: readonly string[] = []

  if (options.variant === 'orchestration') {
    const answer = await call('POST', `${services.orchestrator.baseUrl}/sagas/prescriptions`, body)
    httpStatus = answer.status
    if (answer.status === 200 || answer.status === 201) {
      const report = answer.body as {
        sagaId: string
        conclusion: string | null
        failedStep: string | null
      }
      startedSagaId = report.sagaId
      conclusion = report.conclusion
      reportedFailedStep = report.failedStep
    }
    // O mediador conduz dentro da requisição; o pump existe aqui para mover o
    // outbox dele e provar que os consumidores coreografados ignoram a saga.
    const settled = await settle(services)
    deadLettered = settled.deadLettered
  } else {
    const created = await call('POST', `${services.ehr.baseUrl}/prescriptions`, body)
    httpStatus = created.status
    if (created.status === 201) {
      startedSagaId = (created.body as { sagaId: string }).sagaId
    }
    const settled = await settle(services)
    deadLettered = settled.deadLettered
  }

  const orchestratedEntries =
    startedSagaId === null ? [] : await orchestratedLog(environment, startedSagaId)
  const fragments =
    startedSagaId === null
      ? { entries: [], ehr: [], pharmacy: [], connections: 2 }
      : await choreographedLog(environment, startedSagaId)
  const entries = options.variant === 'orchestration' ? orchestratedEntries : fragments.entries

  const prescription =
    startedSagaId === null ? null : await prescriptionOfSaga(environment, startedSagaId)

  return {
    sagaId: startedSagaId,
    httpStatus,
    conclusion,
    reportedFailedStep,
    completedOrchestrated: orchestratedEntries
      .filter((entry) => entry.outcome === 'completed')
      .map((entry) => entry.step),
    completedEhr: fragments.ehr
      .filter((entry) => entry.outcome === 'completed')
      .map((entry) => entry.step),
    completedPharmacy: fragments.pharmacy
      .filter((entry) => entry.outcome === 'completed')
      .map((entry) => entry.step),
    failedEntries: entries.filter((entry) => entry.outcome === 'failed').length,
    concludedEntries: entries.filter((entry) => entry.outcome === 'concluded').length,
    logFragments:
      options.variant === 'orchestration'
        ? orchestratedEntries.length === 0
          ? 0
          : 1
        : [fragments.ehr, fragments.pharmacy].filter((fragment) => fragment.length > 0).length,
    stock: await stockOf(environment, options.medicationWatched),
    prescription: prescription === null ? 'absent' : prescription.status,
    reservation: startedSagaId === null ? null : await reservationStatusOf(environment, startedSagaId),
    dispensation:
      startedSagaId === null ? null : await dispensationStatusOf(environment, startedSagaId),
    deadLettered,
    patientPrescriptions: await prescriptionCountOf(environment, options.request.patientId),
  }
}

async function runScenario(scenario: MatrixScenario): Promise<Observation> {
  const observation = await run({
    variant: scenario.variant,
    request: scenario.request,
    inject: scenario.inject,
    medicationWatched: scenario.request.medicationId,
  })
  observed.set(scenario.id, observation)
  return observation
}

async function runControl(
  scenario: MatrixScenario,
  control: NegativeControl,
): Promise<Observation> {
  return run({
    variant: scenario.variant,
    request: control.request,
    // O controle de injeção registra O MESMO PLANO. Se ele não registrasse, os
    // dois ramos difeririam em duas coisas — a flag e o plano — e nenhuma das
    // duas ficaria isolada.
    inject: control.kind === 'injection-off' ? scenario.inject : null,
    medicationWatched: control.request.medicationId,
  })
}

/**
 * A TERCEIRA ASSERÇÃO, por extenso.
 *
 * O controle tem de terminar em SUCESSO e tem de terminar DIFERENTE do
 * cenário. A segunda metade é a que importa: dois ramos com o mesmo estado
 * final significam que a variável trocada não mudou nada, e aí o cenário
 * poderia estar "compensando" por um motivo que não tem nada a ver com o que
 * o nome dele promete.
 */
function requireTheBranchChanged(
  scenario: MatrixScenario,
  control: NegativeControl,
  controlled: Observation,
): void {
  const scenarioState = finalStateOf(observationOf(scenario.id))
  const controlState = finalStateOf(controlled)
  if (controlState === scenarioState) {
    throw new Error(
      `the control of ${scenario.id} measures nothing: changing "${control.variableChanged}" ` +
        `left the system in exactly the same final state, ${controlState}. Two branches with ` +
        'the same outcome mean the scenario did not depend on what it claims to depend on.',
    )
  }
  expect(controlled.prescription).toBe('fulfilled')
  expect(controlled.stock).toEqual(control.stockAfter)
}

const FAILURES = MATRIX.filter((scenario) => scenario.failureAt !== 'none')

describe('the matrix declares exactly what §7.2 demands', () => {
  it('has ten scenarios: four failure points, two variants, two happy paths', () => {
    expect(MATRIX).toHaveLength(10)
    expect(MATRIX.map((scenario) => scenario.id)).toEqual([
      'H-O',
      'H-C',
      'S1-O',
      'S2-O',
      'S3-O',
      'S4-O',
      'S1-C',
      'S2-C',
      'S3-C',
      'S4-C',
    ])
    expect(MATRIX.filter((scenario) => scenario.variant === 'orchestration')).toHaveLength(5)
    expect(MATRIX.filter((scenario) => scenario.variant === 'choreography')).toHaveLength(5)
    expect(FAILURES).toHaveLength(8)
  })

  it('gives every failure scenario a negative control, and names the one variable it moves', () => {
    // Um cenário de falha sem controle é um teste que passa igualmente contra
    // um sistema simplesmente quebrado. Esta é a asserção que impede um
    // cenário novo de entrar sem ele.
    for (const scenario of FAILURES) {
      expect(scenario.control, scenario.id).not.toBeNull()
      expect(scenario.control?.variableChanged.length, scenario.id).toBeGreaterThan(0)
    }
    expect(MATRIX.filter((scenario) => scenario.control !== null)).toHaveLength(8)
  })

  it('demands the compensations the plan tabulates, point by point', () => {
    const required = Object.fromEntries(
      FAILURES.map((scenario) => [scenario.id, [...scenario.compensations]]),
    )
    expect(required).toEqual({
      'S1-O': [],
      'S1-C': [],
      'S2-O': ['MarkPrescriptionUnfulfilled'],
      'S2-C': ['MarkPrescriptionUnfulfilled'],
      'S3-O': ['ReleaseReservation', 'MarkPrescriptionUnfulfilled'],
      'S3-C': ['ReleaseReservation', 'MarkPrescriptionUnfulfilled'],
      'S4-O': ['CancelDispensation', 'ReleaseReservation', 'MarkPrescriptionUnfulfilled'],
      'S4-C': ['CancelDispensation', 'ReleaseReservation', 'MarkPrescriptionUnfulfilled'],
    })
  })

  it('registers the fault plan on the process that OWNS the step, derived and not written', () => {
    // O dono sai de `step.service`, declarado pelo passo. Escrever "a farmácia"
    // ao lado do cenário criaria um segundo lugar que diz a mesma coisa — e a
    // divergência seria SILENCIOSA: o plano iria para o processo errado e a
    // injeção simplesmente não aconteceria.
    expect(serviceOf('ConfirmDispensation')).toBe('pharmacy')
    expect(serviceOf('MarkPrescriptionFulfilled')).toBe('ehr')
    for (const scenario of FAILURES) {
      if (scenario.inject === null) continue
      expect(faultPlanOf(scenario.inject, 'SAGA-X')).toHaveLength(MAXIMUM_ATTEMPTS)
      expect(serviceOf(scenario.inject), scenario.id).toBe(
        scenario.failureAt === 'S4' ? 'ehr' : 'pharmacy',
      )
    }
  })
})

describe('the ten scenarios, with the injector installed', () => {
  beforeAll(async () => {
    services = await startSagaServices({ faultInjection: true })
    broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), SAGA_TOPOLOGY_PREFIX)
    await broker.declareDeadLetter()
  })

  afterAll(async () => {
    await services.stopAll()
    await broker.close()
    await resetToSeed(environment)
  })

  for (const scenario of MATRIX) {
    it(`${scenario.id}: ${scenario.summary}`, async () => {
      const result = await runScenario(scenario)
      const expectedSteps = expectedCompletions(scenario, serviceOf)

      // ─── PRIMEIRA ASSERÇÃO: os passos que executaram, lidos do banco.
      if (scenario.variant === 'orchestration') {
        expect(result.completedOrchestrated).toEqual(expectedSteps.orchestrated)
        // E o log coreografado fica VAZIO: os serviços publicam os mesmos
        // fatos nas duas variantes, e o consumidor ignora a saga que o
        // mediador está conduzindo.
        expect(result.completedEhr).toEqual([])
        expect(result.completedPharmacy).toEqual([])
      } else {
        expect(result.completedEhr).toEqual(expectedSteps.ehr)
        expect(result.completedPharmacy).toEqual(expectedSteps.pharmacy)
        expect(result.completedOrchestrated).toEqual([])
      }

      // Quantas vezes o passo que falhou foi tentado. UMA para uma recusa de
      // domínio, TRÊS para uma falha injetada — e é por isso que os dois casos
      // não podem ser confundidos lendo o log.
      expect(result.failedEntries).toBe(scenario.failedEntries)

      if (scenario.variant === 'orchestration' && scenario.failureAt !== 'none') {
        expect(result.reportedFailedStep).toBe(failedStepOf(scenario))
        expect(result.conclusion).toBe('compensated')
      }
      if (scenario.variant === 'orchestration' && scenario.failureAt === 'none') {
        expect(result.conclusion).toBe('fulfilled')
      }
      if (scenario.variant === 'choreography') {
        // NINGUÉM CONCLUI UMA SAGA COREOGRAFADA. Achado, não buraco: não
        // existe componente que saiba que ela acabou.
        expect(result.concludedEntries).toBe(0)
      }

      // ─── SEGUNDA ASSERÇÃO: o efeito, com valor literal.
      expect(result.stock).toEqual(scenario.stockAfter)
      expect(result.prescription).toBe(scenario.prescriptionAfter)
      expect(result.reservation).toBe(scenario.reservationAfter)
      expect(result.dispensation).toBe(scenario.dispensationAfter)

      // Nenhum cenário da matriz termina na dead-letter queue: a compensação
      // que falha é outro caso, e ele está em `machinery.spec.ts`.
      expect(result.deadLettered).toEqual([])
    })
  }

  it('S1-C: the choreographed saga never starts, and there is no log to read', async () => {
    // O ACHADO DA LINHA S1 DA MATRIZ, e ele é material do ADR-002.
    //
    // Na coreografia, S1 não é um passo entregue por mensagem: ele é o ato que
    // CRIA a saga, dentro da requisição HTTP. Uma recusa ali significa que a
    // saga nunca existiu — não há identificador, não há correlação, não há
    // fragmento de log em lugar nenhum. O que um operador tem é o 422 da
    // resposta, e só.
    //
    // Na orquestração o mediador já tinha alocado `SAGA-O-00001` antes de
    // chamar o Prontuário, e a recusa ESTÁ no log dele. É a mesma falha de
    // domínio deixando rastro em um lugar e em nenhum.
    const scenario = MATRIX.find((row) => row.id === 'S1-C') as MatrixScenario
    const observation = observationOf(scenario.id)
    expect(observation.httpStatus).toBe(422)
    expect(observation.sagaId).toBeNull()
    expect(observation.logFragments).toBe(0)
    expect(observationOf('S1-O').logFragments).toBe(1)
    // E nada foi criado: a contagem de receitas do paciente alérgico é a do
    // seed — UMA —, não a do seed mais uma. Lido DENTRO do cenário, não
    // depois: uma contagem feita no fim do arquivo mediria o que o último
    // cenário deixou, e não este.
    expect(observation.patientPrescriptions).toBe(1)
    expect(observationOf('S1-O').patientPrescriptions).toBe(1)
  })

  describe('the negative controls whose variable is a fact of the domain', () => {
    for (const scenario of FAILURES.filter(
      (row) => row.control?.kind === 'domain-fact-removed',
    )) {
      const control = scenario.control as NegativeControl
      it(`CONTROL of ${scenario.id}: change ${control.variableChanged} and the saga is fulfilled`, async () => {
        const controlled = await runControl(scenario, control)
        requireTheBranchChanged(scenario, control, controlled)
      })
    }
  })
})

describe('the negative controls whose variable is the injector itself', () => {
  beforeAll(async () => {
    // O MESMO BINÁRIO, AS MESMAS PORTAS, O MESMO PLANO. Só
    // `HOSPITAL_FAULT_INJECTION` não é passada, e por isso
    // `FaultPlan.shouldFail` responde `null` sempre: os três limites de
    // transporte continuam instalados e inertes.
    services = await startSagaServices({ faultInjection: false })
    broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), SAGA_TOPOLOGY_PREFIX)
    await broker.declareDeadLetter()
  })

  afterAll(async () => {
    await services.stopAll()
    await broker.close()
    await resetToSeed(environment)
  })

  it('accepts the plan and says it is not enabled, which is how a test knows its world', () => {
    expect(services.faultInjection).toBe(false)
  })

  for (const scenario of FAILURES.filter((row) => row.control?.kind === 'injection-off')) {
    const control = scenario.control as NegativeControl
    it(`CONTROL of ${scenario.id}: the same plan, the injector off, and the saga is fulfilled`, async () => {
      const controlled = await runControl(scenario, control)
      expect(controlled.failedEntries).toBe(0)
      requireTheBranchChanged(scenario, control, controlled)
    })
  }
})
