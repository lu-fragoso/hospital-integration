// A MATRIZ DA §7.2, DECLARADA COMO DADO — quatro pontos de falha × duas
// variantes + dois caminhos felizes = DEZ cenários, e nenhum deles é opcional.
//
// Ela está aqui, num arquivo que não é um `.spec`, por três razões:
//
//   1. `matrix.spec.ts` ITERA sobre esta lista. Dez cenários escritos à mão
//      seriam dez chances de um deles ganhar uma asserção a menos — e a que
//      faltaria seria sempre a terceira, o controle negativo, porque é a
//      única que não é sobre o cenário em si;
//   2. `benchmark/saga-debuggability/` MEDE sobre o mesmo cenário de falha que
//      a matriz exercita. Dois lugares declarando "a falha em S4" é como os
//      dois passam a falar de coisas diferentes;
//   3. a matriz vira TABELA no ADR-002, e a tabela do ADR é gerada a partir
//      daqui pelo teste que a confere.
//
// ───────────────────────────────────────────────────────────────────────────
// AS TRÊS ASSERÇÕES DE TODO CENÁRIO, e a terceira é a que ninguém escreve:
//
//   1. O PASSO COMPENSADO EXECUTOU. Sem isso, "a compensação funcionou" pode
//      significar "a saga nunca chegou lá" — e um teste chamado "compensa
//      quando o estoque é insuficiente" que passa porque S2 nunca rodou é
//      literalmente a primeira armadilha do plano.
//   2. O EFEITO, COM VALOR LITERAL. `{ quantity: 40, reserved: 0 }`, nunca
//      `> 0`: uma regressão que devolvesse o dobro à prateleira passa verde
//      numa desigualdade. Esta foi a mutação 6 da fase anterior, e ela ficou
//      vermelha exatamente por causa do literal.
//   3. O CONTROLE NEGATIVO. O MESMO cenário, com UMA variável trocada, tem de
//      terminar em sucesso. Se os dois ramos produzirem o mesmo estado final,
//      o teste não está medindo nada e a suíte falha dizendo isso.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE EXISTEM DOIS TIPOS DE CONTROLE, e por que isso não é afrouxamento.
//
// O plano descreve o controle como "o mesmo cenário com a INJEÇÃO DESLIGADA".
// Isso só é um controle para os cenários que injetam: S3 e S4. S1 e S2 falham
// por DOMÍNIO — paciente alérgico, prateleira vazia —, e desligar a injeção
// neles não muda nada, nem deveria: não há injeção para desligar. Um controle
// que não move variável nenhuma é um controle que não isola nada.
//
// A variável de um cenário de domínio é O FATO DE DOMÍNIO, e o controle troca
// exatamente ele, uma única vez:
//
//   * S1 — mesmo medicamento, mesma quantidade, PACIENTE não alérgico;
//   * S2 — mesmo medicamento, mesmo paciente, QUANTIDADE que cabe na
//     prateleira.
//
// Trocar `MED-00003` por `MED-00001` em S2 teria sido o caminho óbvio e está
// errado: ele muda DUAS coisas ao mesmo tempo (o item e a prateleira), e um
// controle que difere em duas não isola nenhuma. É a mesma razão pela qual a
// rota `/internal/fault-plan` existe nos dois mundos.
import {
  MAXIMUM_ATTEMPTS,
  type SagaVariant,
  type StepName,
} from '../context.ts'
import {
  ALLERGIC_PATIENT,
  ALLERGY_MEDICATION,
  INSUFFICIENT_STOCK_DEMAND,
  INSUFFICIENT_STOCK_MEDICATION,
  INSUFFICIENT_STOCK_ON_HAND,
} from '@hospital/persistence'

/** O medicamento folgado: 40 na prateleira, usado por tudo que não é sobre estoque. */
export const ABUNDANT_MEDICATION = 'MED-00001'
export const ABUNDANT_ON_HAND = 40

/** Quantas unidades os cenários que não são sobre estoque pedem. */
export const ORDINARY_DEMAND = 2

/** O paciente sem alergia nenhuma. */
export const ORDINARY_PATIENT = 'PAT-0001'

/** O estoque de `MED-00004`, que existe para a fixture de alergia ter o que reservar. */
export const ALLERGY_MEDICATION_ON_HAND = 30

export const PRESCRIBER = 'CRM/MG 100001'

/** `YYYY-MM-DD`, fato clínico vindo do pedido. Nunca do relógio. */
export const ISSUED_ON = '2026-03-01'

export type FailurePoint = 'none' | 'S1' | 'S2' | 'S3' | 'S4'

/**
 * De onde a falha vem.
 *
 * `domain` é o seed: o paciente é alérgico, a prateleira tem uma unidade.
 * `injected` é o limite de transporte derrubando uma chamada que, no caminho
 * feliz, funciona. A distinção não é cosmética — ela decide quantas vezes se
 * tenta de novo, e portanto quantas entradas `failed` o log carrega.
 */
export type FailureCause = 'domain' | 'injected'

export interface ScenarioRequest {
  readonly patientId: string
  readonly medicationId: string
  readonly quantity: number
}

export interface StockState {
  readonly quantity: number
  readonly reserved: number
}

/**
 * O controle negativo de um cenário de falha.
 *
 * `injection-off` roda o MESMO pedido com o MESMO plano registrado, num
 * processo subido sem `HOSPITAL_FAULT_INJECTION`. `domain-fact-removed` roda
 * no MESMO processo, com a injeção ligada e sem plano, trocando um único campo
 * do pedido.
 */
export type NegativeControl =
  | {
      readonly kind: 'injection-off'
      readonly variableChanged: string
      readonly request: ScenarioRequest
      readonly stockAfter: StockState
    }
  | {
      readonly kind: 'domain-fact-removed'
      readonly variableChanged: string
      readonly request: ScenarioRequest
      readonly stockAfter: StockState
    }

export interface MatrixScenario {
  /** `S3-O`, `S4-C`, … O sufixo é a variante, e ele aparece no nome do teste. */
  readonly id: string
  readonly variant: SagaVariant
  readonly failureAt: FailurePoint
  readonly cause: FailureCause | null
  readonly request: ScenarioRequest
  /** O passo a derrubar. O processo em que o plano é registrado SAI do passo. */
  readonly inject: StepName | null
  /** Os passos para a frente que TÊM de ter terminado antes da falha. */
  readonly forwardCompleted: readonly StepName[]
  /** As compensações que TÊM de executar, na ordem em que desfazem. */
  readonly compensations: readonly StepName[]
  /** O estoque depois, LITERAL. Nunca desigualdade. */
  readonly stockAfter: StockState
  readonly prescriptionAfter: 'fulfilled' | 'unfulfilled' | 'absent'
  readonly reservationAfter: 'held' | 'consumed' | 'released' | null
  readonly dispensationAfter: 'confirmed' | 'cancelled' | null
  /**
   * Quantas entradas `failed` o passo que falhou deixa no log.
   *
   * UMA para uma recusa de domínio, TRÊS para uma falha injetada — e é por
   * isso que os dois casos não podem ser confundidos lendo o log. É este
   * número que `benchmark/saga-debuggability/` publica como a diferença
   * visível entre "o serviço disse não" e "a chamada não chegou".
   */
  readonly failedEntries: number
  readonly control: NegativeControl | null
  /** Em uma linha, para a tabela do ADR-002. Em inglês, como todo identificador. */
  readonly summary: string
}

function abundant(): ScenarioRequest {
  return {
    patientId: ORDINARY_PATIENT,
    medicationId: ABUNDANT_MEDICATION,
    quantity: ORDINARY_DEMAND,
  }
}

/** O estoque do medicamento folgado depois de uma saga que ATENDEU. */
const ABUNDANT_SPENT: StockState = {
  quantity: ABUNDANT_ON_HAND - ORDINARY_DEMAND,
  reserved: 0,
}

/** E depois de uma saga que COMPENSOU: exatamente o que era antes. */
const ABUNDANT_AT_REST: StockState = { quantity: ABUNDANT_ON_HAND, reserved: 0 }

/**
 * O controle dos cenários injetados: mesmo pedido, mesmo plano, injeção
 * desligada. É a ÚNICA variável que muda entre os dois mundos.
 */
const INJECTION_OFF: NegativeControl = {
  kind: 'injection-off',
  variableChanged: 'HOSPITAL_FAULT_INJECTION',
  request: abundant(),
  stockAfter: ABUNDANT_SPENT,
}

const HAPPY_PATHS: readonly MatrixScenario[] = (['orchestration', 'choreography'] as const).map(
  (variant) => ({
    id: variant === 'orchestration' ? 'H-O' : 'H-C',
    variant,
    failureAt: 'none' as const,
    cause: null,
    request: abundant(),
    inject: null,
    forwardCompleted: [
      'CreatePrescription',
      'ReserveStock',
      'ConfirmDispensation',
      'MarkPrescriptionFulfilled',
    ] as readonly StepName[],
    compensations: [] as readonly StepName[],
    stockAfter: ABUNDANT_SPENT,
    prescriptionAfter: 'fulfilled' as const,
    // A reserva foi CONSUMIDA por S3 e a dispensação ficou CONFIRMADA. Os dois
    // estados são o oposto exato dos que as linhas S3 e S4 exigem, e é por
    // isso que o controle negativo delas consegue distinguir os ramos.
    reservationAfter: 'consumed' as const,
    dispensationAfter: 'confirmed' as const,
    failedEntries: 0,
    control: null,
    summary: 'nothing fails: four steps forward and the shelf pays for the prescription',
  }),
)

function failureRow(
  variant: SagaVariant,
  row: Omit<MatrixScenario, 'id' | 'variant'>,
): MatrixScenario {
  return { ...row, id: `${row.failureAt}-${variant === 'orchestration' ? 'O' : 'C'}`, variant }
}

function s1(variant: SagaVariant): MatrixScenario {
  return failureRow(variant, {
    failureAt: 'S1',
    cause: 'domain',
    request: {
      patientId: ALLERGIC_PATIENT,
      medicationId: ALLERGY_MEDICATION,
      quantity: ORDINARY_DEMAND,
    },
    inject: null,
    forwardCompleted: [],
    compensations: [],
    stockAfter: { quantity: ALLERGY_MEDICATION_ON_HAND, reserved: 0 },
    prescriptionAfter: 'absent',
    reservationAfter: null,
    dispensationAfter: null,
    // A ASSIMETRIA DA LINHA S1, e ela é um achado, não um ajuste.
    //
    // Na ORQUESTRAÇÃO o mediador já tinha alocado o identificador da saga
    // antes de chamar o Prontuário, então a recusa vira UMA entrada `failed`
    // no log dele. Na COREOGRAFIA, S1 não é um passo entregue por mensagem:
    // ele é o ato que CRIA a saga, dentro da requisição HTTP. Uma recusa ali
    // significa que a saga nunca existiu — não há identificador, não há
    // correlação e não há log em lugar nenhum. ZERO entradas, e o que o
    // operador tem é o 422 da resposta.
    //
    // É a mesma falha de domínio deixando rastro em um lugar e em nenhum, e é
    // material do ADR-002.
    failedEntries: variant === 'orchestration' ? 1 : 0,
    control: {
      kind: 'domain-fact-removed',
      variableChanged: 'the patient, who is not allergic to this ingredient',
      request: {
        patientId: ORDINARY_PATIENT,
        medicationId: ALLERGY_MEDICATION,
        quantity: ORDINARY_DEMAND,
      },
      stockAfter: {
        quantity: ALLERGY_MEDICATION_ON_HAND - ORDINARY_DEMAND,
        reserved: 0,
      },
    },
    summary: 'the aggregate refuses an allergic prescription: nothing is created, nothing is reserved',
  })
}

function s2(variant: SagaVariant): MatrixScenario {
  return failureRow(variant, {
    failureAt: 'S2',
    cause: 'domain',
    request: {
      patientId: ORDINARY_PATIENT,
      medicationId: INSUFFICIENT_STOCK_MEDICATION,
      quantity: INSUFFICIENT_STOCK_DEMAND,
    },
    inject: null,
    forwardCompleted: ['CreatePrescription'],
    compensations: ['MarkPrescriptionUnfulfilled'],
    stockAfter: { quantity: INSUFFICIENT_STOCK_ON_HAND, reserved: 0 },
    prescriptionAfter: 'unfulfilled',
    reservationAfter: null,
    dispensationAfter: null,
    failedEntries: 1,
    control: {
      kind: 'domain-fact-removed',
      variableChanged: 'the demand, which now fits on the shelf',
      request: {
        patientId: ORDINARY_PATIENT,
        medicationId: INSUFFICIENT_STOCK_MEDICATION,
        quantity: INSUFFICIENT_STOCK_ON_HAND,
      },
      stockAfter: { quantity: 0, reserved: 0 },
    },
    summary: 'the shelf has one unit and the prescription asks for five: the pharmacy refuses',
  })
}

function s3(variant: SagaVariant): MatrixScenario {
  return failureRow(variant, {
    failureAt: 'S3',
    cause: 'injected',
    request: abundant(),
    inject: 'ConfirmDispensation',
    forwardCompleted: ['CreatePrescription', 'ReserveStock'],
    compensations: ['ReleaseReservation', 'MarkPrescriptionUnfulfilled'],
    stockAfter: ABUNDANT_AT_REST,
    prescriptionAfter: 'unfulfilled',
    reservationAfter: 'released',
    dispensationAfter: null,
    failedEntries: MAXIMUM_ATTEMPTS,
    control: INJECTION_OFF,
    summary: 'the dispensation never reaches the pharmacy: the reservation is released',
  })
}

function s4(variant: SagaVariant): MatrixScenario {
  return failureRow(variant, {
    failureAt: 'S4',
    cause: 'injected',
    request: abundant(),
    inject: 'MarkPrescriptionFulfilled',
    forwardCompleted: ['CreatePrescription', 'ReserveStock', 'ConfirmDispensation'],
    compensations: ['CancelDispensation', 'ReleaseReservation', 'MarkPrescriptionUnfulfilled'],
    stockAfter: ABUNDANT_AT_REST,
    prescriptionAfter: 'unfulfilled',
    reservationAfter: 'released',
    dispensationAfter: 'cancelled',
    failedEntries: MAXIMUM_ATTEMPTS,
    control: INJECTION_OFF,
    summary: 'the last step never lands: the whole chain C3, C2, C1 runs backwards',
  })
}

/**
 * OS DEZ. A ordem é a da tabela do plano: os dois caminhos felizes primeiro,
 * depois os quatro pontos de falha, cada um nas duas variantes.
 */
export const MATRIX: readonly MatrixScenario[] = [
  ...HAPPY_PATHS,
  ...(['orchestration', 'choreography'] as const).flatMap((variant) => [
    s1(variant),
    s2(variant),
    s3(variant),
    s4(variant),
  ]),
]

export function scenarioOf(id: string): MatrixScenario {
  const found = MATRIX.find((scenario) => scenario.id === id)
  if (found === undefined) {
    throw new Error(
      `"${id}" names no scenario of the matrix. The ten are ` +
        `${MATRIX.map((scenario) => scenario.id).join(', ')}.`,
    )
  }
  return found
}

/**
 * O plano de injeção de um cenário: TODAS as tentativas, uma entrada por
 * tentativa.
 *
 * O plano é literal e NÃO TEM CURINGA, de propósito. Uma entrada que dissesse
 * "derrube sempre" esconderia a contagem, e é a contagem que faz a saga
 * desistir — "depois de um número PINADO de tentativas, contagem e não tempo".
 * Registrar menos de `MAXIMUM_ATTEMPTS` entradas faria a tentativa seguinte
 * passar, e o cenário terminaria em sucesso com o nome de uma falha.
 */
export function faultPlanOf(
  step: StepName | null,
  sagaId: string,
): readonly { sagaId: string; step: StepName; attempt: number; fault: 'unavailable' }[] {
  if (step === null) return []
  return Array.from({ length: MAXIMUM_ATTEMPTS }, (_, index) => ({
    sagaId,
    step,
    attempt: index + 1,
    fault: 'unavailable' as const,
  }))
}

/** O pedido, na forma que as duas superfícies HTTP aceitam. */
export function prescriptionBodyOf(request: ScenarioRequest): Record<string, unknown> {
  return {
    patientId: request.patientId,
    prescriberCrm: PRESCRIBER,
    issuedOn: ISSUED_ON,
    lines: [
      {
        medicationId: request.medicationId,
        quantity: request.quantity,
        dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
      },
    ],
  }
}

/**
 * Os passos que TÊM de aparecer como `completed`, do ponto de vista de quem
 * lê o log.
 *
 * Na ORQUESTRAÇÃO é uma lista só, na ordem em que o mediador executou: os
 * passos para a frente e depois as compensações. Na COREOGRAFIA o log está
 * partido por serviço, e a ordem que existe é a de DENTRO de cada fragmento —
 * então a expectativa é filtrada por dono. É a mesma declaração produzindo as
 * duas leituras, que é o que impede a matriz de medir duas listas escritas à
 * mão.
 */
export function expectedCompletions(
  scenario: MatrixScenario,
  ownerOf: (step: StepName) => 'ehr' | 'pharmacy',
): { readonly orchestrated: readonly StepName[]; readonly ehr: readonly StepName[]; readonly pharmacy: readonly StepName[] } {
  const all = [...scenario.forwardCompleted, ...scenario.compensations]
  return {
    orchestrated: all,
    ehr: all.filter((step) => ownerOf(step) === 'ehr'),
    pharmacy: all.filter((step) => ownerOf(step) === 'pharmacy'),
  }
}

/**
 * QUAL PASSO FALHA EM CADA PONTO — os rótulos S1…S4 são os da §7.2 do spec.
 *
 * Os quatro nomes estão escritos por extenso e não derivados de
 * `FORWARD_STEPS`, e isso é deliberado: a matriz é a ESPECIFICAÇÃO, e uma
 * especificação derivada da implementação que ela verifica não verifica nada.
 * Se alguém trocar a ordem da sequência, a matriz tem de ficar vermelha — e
 * ela fica, porque os passos que ela exige ter terminado deixariam de bater.
 */
export const STEP_AT: Readonly<Record<Exclude<FailurePoint, 'none'>, StepName>> = {
  S1: 'CreatePrescription',
  S2: 'ReserveStock',
  S3: 'ConfirmDispensation',
  S4: 'MarkPrescriptionFulfilled',
}

export function failedStepOf(scenario: MatrixScenario): StepName | null {
  return scenario.failureAt === 'none' ? null : STEP_AT[scenario.failureAt]
}
