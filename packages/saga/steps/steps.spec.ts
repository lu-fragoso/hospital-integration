// OS SETE PASSOS COMO UNIDADES NOMEADAS — e a prova de que as duas variantes
// usam OS MESMOS OBJETOS.
//
// Este é o teste que impede a falha que o plano nomeia: "se orquestração e
// coreografia acabarem com duas cópias da lógica do passo, a comparação
// posterior mede a duplicação, não o estilo". A asserção é de IDENTIDADE
// REFERENCIAL — `toBe`, não `toEqual`: dois objetos com o mesmo conteúdo
// passariam num `toEqual` e seriam exatamente a duplicação que se quer
// impedir.
import { describe, expect, it } from 'vitest'
import { STEP_NAMES, type StepName } from '../context.ts'
import { CancelDispensation } from './cancel-dispensation.ts'
import { ConfirmDispensation } from './confirm-dispensation.ts'
import { CreatePrescription } from './create-prescription.ts'
import { MarkPrescriptionFulfilled } from './mark-prescription-fulfilled.ts'
import { MarkPrescriptionUnfulfilled } from './mark-prescription-unfulfilled.ts'
import { ReleaseReservation } from './release-reservation.ts'
import { ReserveStock } from './reserve-stock.ts'
import type { SagaStep } from './step.ts'
import { catalogueOfSteps, serviceOf, stepNamed } from './catalogue.ts'
import { EHR_REACTIONS } from '../choreography/ehr-reactions.ts'
import { PHARMACY_REACTIONS } from '../choreography/pharmacy-reactions.ts'
import { compensationFor, compensationPlanFor, FORWARD_STEPS } from '../orchestration/sequence.ts'

const ALL: readonly SagaStep[] = [
  CreatePrescription,
  ReserveStock,
  ConfirmDispensation,
  MarkPrescriptionFulfilled,
  CancelDispensation,
  ReleaseReservation,
  MarkPrescriptionUnfulfilled,
]

describe('the seven steps are named units, in English, declared once', () => {
  it('declares exactly the names of §7.2, and nothing else', () => {
    expect([...STEP_NAMES]).toEqual([
      'CreatePrescription',
      'ReserveStock',
      'ConfirmDispensation',
      'MarkPrescriptionFulfilled',
      'CancelDispensation',
      'ReleaseReservation',
      'MarkPrescriptionUnfulfilled',
    ])
  })

  it('has one unit per name, and each unit answers by its own name', () => {
    expect(ALL.map((step) => step.name).sort()).toEqual([...STEP_NAMES].sort())
    for (const step of ALL) {
      expect(STEP_NAMES as readonly StepName[]).toContain(step.name)
    }
  })

  it('has a catalogue that holds every one of them, by identity', () => {
    // O catálogo é o que permite a quem tem só o NOME na mão — por exemplo
    // depois de ler uma linha do log de saga — chegar ao `service` e ao `kind`
    // declarados pelo passo. `toBe` de novo: se ele guardasse cópias, a medição
    // de `benchmark/saga-debuggability/` contaria donos de outros objetos.
    expect(catalogueOfSteps()).toEqual(ALL)
    for (const step of ALL) expect(stepNamed(step.name)).toBe(step)
    expect(serviceOf('ConfirmDispensation')).toBe('pharmacy')
    expect(serviceOf('MarkPrescriptionUnfulfilled')).toBe('ehr')
  })

  it('declares which service runs each one, and whether it undoes or does', () => {
    expect(ALL.map((step) => `${step.name} ${step.service} ${step.kind}`)).toEqual([
      'CreatePrescription ehr forward',
      'ReserveStock pharmacy forward',
      'ConfirmDispensation pharmacy forward',
      'MarkPrescriptionFulfilled ehr forward',
      'CancelDispensation pharmacy compensation',
      'ReleaseReservation pharmacy compensation',
      'MarkPrescriptionUnfulfilled ehr compensation',
    ])
  })
})

describe('the two variants reuse the same step objects, not two copies of them', () => {
  it('finds the orchestration forward list made of the very same four units', () => {
    // `toBe`: identidade, não igualdade. Duas cópias com o mesmo conteúdo
    // passariam num `toEqual` — e seriam exatamente o que esta asserção
    // existe para impedir.
    expect(FORWARD_STEPS[0]).toBe(CreatePrescription)
    expect(FORWARD_STEPS[1]).toBe(ReserveStock)
    expect(FORWARD_STEPS[2]).toBe(ConfirmDispensation)
    expect(FORWARD_STEPS[3]).toBe(MarkPrescriptionFulfilled)
  })

  it('finds the same units inside the reaction tables of the two services', () => {
    const reacted = [...EHR_REACTIONS, ...PHARMACY_REACTIONS].map((reaction) => reaction.step)
    expect(reacted).toContain(ReserveStock)
    expect(reacted).toContain(ConfirmDispensation)
    expect(reacted).toContain(MarkPrescriptionFulfilled)
    expect(reacted).toContain(CancelDispensation)
    expect(reacted).toContain(ReleaseReservation)
    expect(reacted).toContain(MarkPrescriptionUnfulfilled)
  })

  it('covers every step in at least one of the two variants, so none is dead code', () => {
    const exercised = new Set<StepName>([
      ...FORWARD_STEPS.map((step) => step.name),
      ...[...EHR_REACTIONS, ...PHARMACY_REACTIONS].map((reaction) => reaction.step.name),
      ...ALL.map((step) => compensationFor(step.name)?.name).filter(
        (name): name is StepName => name !== undefined,
      ),
    ])
    expect([...exercised].sort()).toEqual([...STEP_NAMES].sort())
  })
})

describe('the compensation map is the one the §7.2 matrix demands', () => {
  it('undoes S1, S2 and S3, and leaves S4 without a compensation', () => {
    expect(compensationFor('CreatePrescription')).toBe(MarkPrescriptionUnfulfilled)
    expect(compensationFor('ReserveStock')).toBe(ReleaseReservation)
    expect(compensationFor('ConfirmDispensation')).toBe(CancelDispensation)
    expect(compensationFor('MarkPrescriptionFulfilled')).toBeNull()
  })

  it('produces each line of the matrix, in reverse order of what completed', () => {
    // As quatro linhas da tabela "Falha em → Compensações que TÊM de executar".
    expect(compensationPlanFor([]).map((step) => step.name)).toEqual([])
    expect(compensationPlanFor(['CreatePrescription']).map((step) => step.name)).toEqual([
      'MarkPrescriptionUnfulfilled',
    ])
    expect(
      compensationPlanFor(['CreatePrescription', 'ReserveStock']).map((step) => step.name),
    ).toEqual(['ReleaseReservation', 'MarkPrescriptionUnfulfilled'])
    expect(
      compensationPlanFor([
        'CreatePrescription',
        'ReserveStock',
        'ConfirmDispensation',
      ]).map((step) => step.name),
    ).toEqual(['CancelDispensation', 'ReleaseReservation', 'MarkPrescriptionUnfulfilled'])
  })

  it('CONSTRUCTED FAILURE: the plan is not simply the completed list reversed', () => {
    // Se `compensationPlanFor` devolvesse os próprios passos invertidos em vez
    // das compensações deles, a asserção acima passaria em forma e falharia em
    // conteúdo. Esta linha fixa a diferença: nenhum passo PARA A FRENTE
    // aparece num plano de compensação.
    const plan = compensationPlanFor(['CreatePrescription', 'ReserveStock', 'ConfirmDispensation'])
    expect(plan.every((step) => step.kind === 'compensation')).toBe(true)
  })
})
