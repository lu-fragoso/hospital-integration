// O CONTROLE NEGATIVO — e ele é o guarda que torna a falha irrepresentável em
// vez de apenas melhor testada.
//
// O plano é explícito: "o mesmo cenário com a injeção desligada tem de
// terminar no estado de sucesso. Se os dois ramos produzirem o mesmo estado
// final, o teste não está medindo nada, e a suíte falha dizendo exatamente
// isso."
//
// A ÚNICA DIFERENÇA ENTRE ESTE ARQUIVO E `machinery.spec.ts` É UMA VARIÁVEL DE
// AMBIENTE. Mesmo binário, mesmas portas, mesmo plano de falha registrado,
// mesmos pedidos. `HOSPITAL_FAULT_INJECTION` não é passada, e por isso
// `FaultPlan.shouldFail` responde `null` sempre — os três limites de
// transporte continuam instalados e inertes.
//
// É ISSO QUE DISTINGUE UM INJETOR NO LIMITE DE TRANSPORTE DE UM DUBLÊ: se
// trocar o injetor por outra coisa não mudasse nada no caminho de produção,
// estes dois arquivos produziriam o mesmo estado final e nenhum dos dois
// estaria medindo coisa alguma.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import { localEnvironment, resetToSeed } from '@hospital/persistence'
import {
  call,
  choreographedLog,
  clearFaultPlans,
  orchestratedLog,
  prescriptionOfSaga,
  registerFaultPlan,
  settle,
  stockOf,
} from '../testing/harness.ts'
import {
  startSagaServices,
  SAGA_TOPOLOGY_PREFIX,
  type StartedSagaServices,
} from '../testing/services.ts'

const environment = localEnvironment()

const FIRST_ORCHESTRATED = 'SAGA-O-00001'
const FIRST_CHOREOGRAPHED = 'SAGA-00003'

const QUEUES = [
  `${SAGA_TOPOLOGY_PREFIX}ehr.saga-reactions`,
  `${SAGA_TOPOLOGY_PREFIX}pharmacy.saga-reactions`,
]

const PRESCRIPTION = {
  patientId: 'PAT-0001',
  prescriberCrm: 'CRM/MG 100001',
  issuedOn: '2026-03-01',
  lines: [
    {
      medicationId: 'MED-00001',
      quantity: 2,
      dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
    },
  ],
}

let services: StartedSagaServices
let broker: BrokerSession

beforeAll(async () => {
  services = await startSagaServices({ faultInjection: false })
  broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), SAGA_TOPOLOGY_PREFIX)
  await broker.declareDeadLetter()
})

afterAll(async () => {
  await services.stopAll()
  await broker.close()
  await resetToSeed(environment)
})

beforeEach(async () => {
  await clearFaultPlans(services)
  for (const queue of QUEUES) await broker.purge(queue)
  await broker.purge(broker.deadLetterQueue)
  await resetToSeed(environment)
})

describe('with the injector off, the plan is accepted and does nothing', () => {
  it('says so in the answer, which is how a test knows which of the two worlds it is in', async () => {
    const registered = await registerFaultPlan(services.pharmacy.baseUrl, [
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
    ])
    // `enabled: false` com o plano REGISTRADO. A rota existe nos dois mundos
    // de propósito: se ela sumisse junto com a flag, o controle negativo
    // passaria a diferir do cenário em DUAS coisas, e um controle que difere
    // em duas não isola nenhuma.
    expect(registered).toEqual({ enabled: false, registered: 1 })
  })

  it('CONTROL for the gRPC boundary: S3 does not fail, and the saga is fulfilled', async () => {
    await registerFaultPlan(services.pharmacy.baseUrl, [
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 2, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 3, fault: 'unavailable' },
    ])

    const result = await call('POST', `${services.orchestrator.baseUrl}/sagas/prescriptions`, PRESCRIPTION)
    expect(result.status).toBe(201)
    expect((result.body as { conclusion: string }).conclusion).toBe('fulfilled')

    const log = await orchestratedLog(environment, FIRST_ORCHESTRATED)
    expect(log.filter((entry) => entry.outcome === 'failed')).toEqual([])
    expect((await prescriptionOfSaga(environment, FIRST_ORCHESTRATED))?.status).toBe('fulfilled')
    expect(await stockOf(environment, 'MED-00001')).toEqual({ quantity: 38, reserved: 0 })
  })

  it('CONTROL for the AMQP boundary: S4 does not fail, and the saga is fulfilled', async () => {
    await registerFaultPlan(services.ehr.baseUrl, [
      {
        sagaId: FIRST_CHOREOGRAPHED,
        step: 'MarkPrescriptionFulfilled',
        attempt: 1,
        fault: 'unavailable',
      },
      {
        sagaId: FIRST_CHOREOGRAPHED,
        step: 'MarkPrescriptionFulfilled',
        attempt: 2,
        fault: 'unavailable',
      },
      {
        sagaId: FIRST_CHOREOGRAPHED,
        step: 'MarkPrescriptionFulfilled',
        attempt: 3,
        fault: 'unavailable',
      },
    ])

    const created = await call('POST', `${services.ehr.baseUrl}/prescriptions`, PRESCRIPTION)
    expect(created.status).toBe(201)
    const sagaId = (created.body as { sagaId: string }).sagaId

    const report = await settle(services)
    expect(report.failed).toEqual([])
    expect(report.deadLettered).toEqual([])

    const log = await choreographedLog(environment, sagaId)
    expect(log.entries.filter((entry) => entry.outcome === 'failed')).toEqual([])
    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('fulfilled')
    expect(await stockOf(environment, 'MED-00001')).toEqual({ quantity: 38, reserved: 0 })
  })
})
