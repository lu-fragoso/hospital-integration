// A MÁQUINA DA COMPENSAÇÃO, EXERCITADA — contra três processos, um Postgres e
// um RabbitMQ de verdade.
//
// ESTE ARQUIVO NÃO É A MATRIZ DA §7.2. A matriz são dez cenários (4 pontos de
// falha × 2 variantes + 2 caminhos felizes), cada um com as três asserções
// obrigatórias, e ela é o entregável da próxima etapa. O que está aqui é o
// mínimo que PROVA QUE A MÁQUINA EXISTE E FUNCIONA, para que a matriz tenha o
// que exercitar:
//
//   1. o caminho feliz atravessa as DUAS variantes;
//   2. uma falha de DOMÍNIO (estoque insuficiente) compensa nas duas;
//   3. o INTERCEPTOR gRPC é um limite de transporte de verdade — a falha
//      injetada em S3 derruba a chamada do mediador, e o controle negativo
//      (mesmo cenário, injeção desligada) está em `negative-control.spec.ts`;
//   4. o MIDDLEWARE DO CONSUMIDOR AMQP é um limite de transporte de verdade —
//      a falha injetada em S4 na coreografia dispara a cadeia inteira C3, C2,
//      C1;
//   5. uma COMPENSAÇÃO QUE FALHA termina na dead-letter exchange, com
//      `compensation_failed` no log e a saga NÃO concluída.
//
// POR QUE O PLANO DE FALHA É REGISTRADO ANTES DE A SAGA COMEÇAR. Ele é
// chaveado por `sagaId`, e o identificador só existe depois que a saga começa —
// mas ele é DETERMINÍSTICO: `resetToSeed` rebobina as duas sequências, de modo
// que a primeira saga orquestrada depois dele é sempre `SAGA-O-00001` e a
// primeira coreografada é sempre `SAGA-00003`. Determinismo de identificador é
// restrição global deste repositório, e aqui ele é usado em vez de contornado.
//
// NENHUM `sleep`, NENHUMA DESIGUALDADE ONDE CABE VALOR LITERAL, NENHUM
// BARRAMENTO EM PROCESSO. As três proibições da fase, e a terceira é imposta
// por `.dependency-cruiser.js` e não por este comentário.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import {
  localEnvironment,
  resetToSeed,
  INSUFFICIENT_STOCK_DEMAND,
  INSUFFICIENT_STOCK_MEDICATION,
  INSUFFICIENT_STOCK_ON_HAND,
} from '@hospital/persistence'
import {
  call,
  choreographedLog,
  clearFaultPlans,
  dispensationStatusOf,
  orchestratedLog,
  prescriptionOfSaga,
  registerFaultPlan,
  reservationStatusOf,
  settle,
  stockOf,
} from '../testing/harness.ts'
import { startSagaServices, SAGA_TOPOLOGY_PREFIX, type StartedSagaServices } from '../testing/services.ts'

const environment = localEnvironment()

/** O primeiro identificador que cada alocador produz depois de `resetToSeed`. */
const FIRST_ORCHESTRATED = 'SAGA-O-00001'
const FIRST_CHOREOGRAPHED = 'SAGA-00003'

const QUEUES = [
  `${SAGA_TOPOLOGY_PREFIX}ehr.saga-reactions`,
  `${SAGA_TOPOLOGY_PREFIX}pharmacy.saga-reactions`,
]

/** O medicamento folgado, usado pelos cenários que não são sobre estoque. */
const ABUNDANT = { medicationId: 'MED-00001', quantity: 2, atRest: { quantity: 40, reserved: 0 } }

function prescriptionOf(medicationId: string, quantity: number): Record<string, unknown> {
  return {
    patientId: 'PAT-0001',
    prescriberCrm: 'CRM/MG 100001',
    issuedOn: '2026-03-01',
    lines: [
      {
        medicationId,
        quantity,
        dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
      },
    ],
  }
}

let services: StartedSagaServices
let broker: BrokerSession

interface MediatorAnswer {
  readonly sagaId: string
  readonly conclusion: string | null
  readonly failedStep: string | null
  readonly compensationFailedAt: string | null
}

async function orchestrate(body: Record<string, unknown>): Promise<MediatorAnswer> {
  const result = await call('POST', `${services.orchestrator.baseUrl}/sagas/prescriptions`, body)
  expect([200, 201]).toContain(result.status)
  return result.body as MediatorAnswer
}

async function choreograph(body: Record<string, unknown>): Promise<string> {
  const created = await call('POST', `${services.ehr.baseUrl}/prescriptions`, body)
  expect(created.status).toBe(201)
  return (created.body as { sagaId: string }).sagaId
}

/** Quantas mensagens estão na DLQ, e quais correlações elas carregam. */
async function deadLetters(): Promise<readonly string[]> {
  const found: string[] = []
  for (;;) {
    const message = await broker.fetch(broker.deadLetterQueue)
    if (message === null) return found
    const body = JSON.parse(message.content.toString('utf8')) as { correlationId?: string }
    found.push(body.correlationId ?? '<none>')
    broker.ack(message)
  }
}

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

beforeEach(async () => {
  // O estado inicial de CADA cenário: plano de falha esquecido, as três filas
  // vazias, o banco como as migrations o deixaram. Uma mensagem sobrando de um
  // cenário anterior seria processada pelo seguinte, e a suíte passaria a
  // falhar de vez em quando — que é a intermitência que este repositório não
  // tem.
  await clearFaultPlans(services)
  for (const queue of QUEUES) await broker.purge(queue)
  await broker.purge(broker.deadLetterQueue)
  await resetToSeed(environment)
})

describe('the happy path crosses both variants, over the same seven steps', () => {
  it('fulfils an orchestrated saga inside one request, with the whole log in one place', async () => {
    const answer = await orchestrate(prescriptionOf(ABUNDANT.medicationId, ABUNDANT.quantity))
    expect(answer.sagaId).toBe(FIRST_ORCHESTRATED)
    expect(answer.conclusion).toBe('fulfilled')
    expect(answer.failedStep).toBeNull()

    const prescription = await prescriptionOfSaga(environment, FIRST_ORCHESTRATED)
    expect(prescription?.status).toBe('fulfilled')
    expect(await stockOf(environment, ABUNDANT.medicationId)).toEqual({ quantity: 38, reserved: 0 })

    // UMA conexão, um role, e o log inteiro. É esta a diferença que a §7.2
    // manda contar, e ela aparece antes de qualquer medição.
    const log = await orchestratedLog(environment, FIRST_ORCHESTRATED)
    expect(log.filter((entry) => entry.outcome === 'completed').map((entry) => entry.step)).toEqual([
      'CreatePrescription',
      'ReserveStock',
      'ConfirmDispensation',
      'MarkPrescriptionFulfilled',
    ])
    expect(log.filter((entry) => entry.outcome === 'concluded')).toHaveLength(1)

    // E OS SERVIÇOS NÃO ESCREVERAM NADA. Numa saga orquestrada eles publicam
    // os mesmos fatos — a Farmácia grava `stock.reserved` no outbox tendo sido
    // CHAMADA, não tendo reagido —, e os consumidores coreografados os
    // ignoram pela variante lida do prefixo do identificador.
    //
    // ESTA É A ASSERÇÃO QUE PROVA O FILTRO, e ela existe porque a mutação que
    // o remove passou VERDE sem ela: a idempotência dos comandos (inbox com
    // chave `<sagaId>:<Step>`) absorve a reexecução, e o estado final fica
    // igual. O que NÃO fica igual é o log — duas variantes conduzindo a mesma
    // saga deixam rastro nos dois lugares, e um operador lendo o log do
    // Prontuário veria passos que o mediador nunca mandou executar.
    await settle(services)
    const fragments = await choreographedLog(environment, FIRST_ORCHESTRATED)
    expect(fragments.entries).toEqual([])
  })

  it('fulfils a choreographed saga by moving messages, with the log split in two', async () => {
    const sagaId = await choreograph(prescriptionOf(ABUNDANT.medicationId, ABUNDANT.quantity))
    expect(sagaId).toBe(FIRST_CHOREOGRAPHED)

    // A asserção que importa ANTES do pump: nada aconteceu ainda. Sem ela,
    // este teste passaria igualmente se o caminho inteiro rodasse dentro da
    // requisição HTTP — e aí não haveria coreografia nenhuma sendo exercitada.
    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('pending')

    const report = await settle(services)
    expect(report.failed).toEqual([])
    expect(report.deadLettered).toEqual([])

    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('fulfilled')
    expect(await stockOf(environment, ABUNDANT.medicationId)).toEqual({ quantity: 38, reserved: 0 })

    const log = await choreographedLog(environment, sagaId)
    expect(log.connections).toBe(2)
    expect(log.ehr.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'CreatePrescription',
      'MarkPrescriptionFulfilled',
    ])
    expect(log.pharmacy.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'ReserveStock',
      'ConfirmDispensation',
    ])
    // NINGUÉM CONCLUI UMA SAGA COREOGRAFADA, e isto é achado, não buraco: não
    // existe componente que saiba que ela acabou. O desfecho é lido do ESTADO.
    expect(log.entries.filter((entry) => entry.outcome === 'concluded')).toEqual([])
  })
})

describe('a domain refusal compensates, and the stock comes back to a literal value', () => {
  it('compensates an orchestrated saga when the shelf has less than the prescription asks', async () => {
    const answer = await orchestrate(
      prescriptionOf(INSUFFICIENT_STOCK_MEDICATION, INSUFFICIENT_STOCK_DEMAND),
    )
    expect(answer.conclusion).toBe('compensated')
    expect(answer.failedStep).toBe('ReserveStock')

    const log = await orchestratedLog(environment, answer.sagaId)
    // O PRIMEIRO DOS TRÊS GUARDAS: o passo compensado EXECUTOU. Sem isto,
    // "a compensação funcionou" poderia significar "a saga nunca chegou lá".
    expect(log.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'CreatePrescription',
      'MarkPrescriptionUnfulfilled',
    ])
    // UMA tentativa só: uma recusa de regra não se tenta de novo.
    expect(log.filter((e) => e.step === 'ReserveStock' && e.outcome === 'failed')).toHaveLength(1)

    expect((await prescriptionOfSaga(environment, answer.sagaId))?.status).toBe('unfulfilled')
    // O SEGUNDO GUARDA: valor literal, nunca `> 0`. Uma regressão que
    // liberasse o dobro passaria verde numa desigualdade.
    expect(await stockOf(environment, INSUFFICIENT_STOCK_MEDICATION)).toEqual({
      quantity: INSUFFICIENT_STOCK_ON_HAND,
      reserved: 0,
    })
  })

  it('compensates a choreographed saga over the broker, with no component knowing the order', async () => {
    const sagaId = await choreograph(
      prescriptionOf(INSUFFICIENT_STOCK_MEDICATION, INSUFFICIENT_STOCK_DEMAND),
    )
    const report = await settle(services)
    expect(report.deadLettered).toEqual([])

    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('unfulfilled')
    expect(await stockOf(environment, INSUFFICIENT_STOCK_MEDICATION)).toEqual({
      quantity: INSUFFICIENT_STOCK_ON_HAND,
      reserved: 0,
    })

    const log = await choreographedLog(environment, sagaId)
    expect(log.pharmacy.filter((e) => e.outcome === 'failed').map((e) => e.step)).toEqual([
      'ReserveStock',
    ])
    expect(log.ehr.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'CreatePrescription',
      'MarkPrescriptionUnfulfilled',
    ])
  })
})

describe('the gRPC interceptor is a transport boundary, not a stand-in', () => {
  it('makes ConfirmDispensation UNAVAILABLE, and the mediator compensates S2 and S1', async () => {
    // O plano é explícito e chaveado pela saga que ainda vai existir. As três
    // tentativas são as três de `MAXIMUM_ATTEMPTS`: a saga desiste por
    // CONTAGEM, nunca por tempo.
    const registered = await registerFaultPlan(services.pharmacy.baseUrl, [
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 2, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 3, fault: 'unavailable' },
    ])
    expect(registered).toEqual({ enabled: true, registered: 3 })

    const answer = await orchestrate(prescriptionOf(ABUNDANT.medicationId, ABUNDANT.quantity))
    expect(answer.sagaId).toBe(FIRST_ORCHESTRATED)
    expect(answer.conclusion).toBe('compensated')
    expect(answer.failedStep).toBe('ConfirmDispensation')

    const log = await orchestratedLog(environment, FIRST_ORCHESTRATED)
    // TRÊS tentativas, porque uma falha de transporte se tenta de novo — e é
    // isso que a distingue, no próprio log, de uma recusa de domínio.
    expect(log.filter((e) => e.step === 'ConfirmDispensation' && e.outcome === 'failed')).toHaveLength(3)
    expect(log.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'CreatePrescription',
      'ReserveStock',
      'ReleaseReservation',
      'MarkPrescriptionUnfulfilled',
    ])
    expect(log.some((e) => e.detail?.includes('UNAVAILABLE') === true)).toBe(true)

    expect(await reservationStatusOf(environment, FIRST_ORCHESTRATED)).toBe('released')
    expect((await prescriptionOfSaga(environment, FIRST_ORCHESTRATED))?.status).toBe('unfulfilled')
    expect(await stockOf(environment, ABUNDANT.medicationId)).toEqual(ABUNDANT.atRest)
  })
})

describe('the AMQP consumer middleware is a transport boundary, not a stand-in', () => {
  it('makes S4 fail in the choreography, and C3, C2 and C1 run in that order', async () => {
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

    const sagaId = await choreograph(prescriptionOf(ABUNDANT.medicationId, ABUNDANT.quantity))
    const report = await settle(services)
    expect(report.deadLettered).toEqual([])

    const log = await choreographedLog(environment, sagaId)
    expect(log.ehr.filter((e) => e.step === 'MarkPrescriptionFulfilled' && e.outcome === 'failed'))
      .toHaveLength(3)
    // A CADEIA INTEIRA, na ordem inversa dos passos que terminaram — e nenhum
    // componente a conhece: cada serviço reagiu a um evento e executou um
    // passo seu.
    expect(log.pharmacy.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'ReserveStock',
      'ConfirmDispensation',
      'CancelDispensation',
      'ReleaseReservation',
    ])
    expect(log.ehr.filter((e) => e.outcome === 'completed').map((e) => e.step)).toEqual([
      'CreatePrescription',
      'MarkPrescriptionUnfulfilled',
    ])

    expect(await dispensationStatusOf(environment, sagaId)).toBe('cancelled')
    expect(await reservationStatusOf(environment, sagaId)).toBe('released')
    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('unfulfilled')
    expect(await stockOf(environment, ABUNDANT.medicationId)).toEqual(ABUNDANT.atRest)
  })
})

describe('when the compensation itself fails, the system fails loud', () => {
  it('dead-letters the message, records compensation_failed, and does not conclude (choreography)', async () => {
    await registerFaultPlan(services.pharmacy.baseUrl, [
      { sagaId: FIRST_CHOREOGRAPHED, step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
      { sagaId: FIRST_CHOREOGRAPHED, step: 'ConfirmDispensation', attempt: 2, fault: 'unavailable' },
      { sagaId: FIRST_CHOREOGRAPHED, step: 'ConfirmDispensation', attempt: 3, fault: 'unavailable' },
      { sagaId: FIRST_CHOREOGRAPHED, step: 'ReleaseReservation', attempt: 1, fault: 'unavailable' },
      { sagaId: FIRST_CHOREOGRAPHED, step: 'ReleaseReservation', attempt: 2, fault: 'unavailable' },
      { sagaId: FIRST_CHOREOGRAPHED, step: 'ReleaseReservation', attempt: 3, fault: 'unavailable' },
    ])

    const sagaId = await choreograph(prescriptionOf(ABUNDANT.medicationId, ABUNDANT.quantity))
    const report = await settle(services)
    expect(report.deadLettered).toHaveLength(1)

    const log = await choreographedLog(environment, sagaId)
    expect(
      log.pharmacy.filter((e) => e.outcome === 'compensation_failed').map((e) => e.step),
    ).toEqual(['ReleaseReservation'])

    // A SAGA NÃO É CONCLUÍDA: C1 nunca roda, a receita fica `pending`, e o
    // estoque fica PRESO no valor reservado. A partir daqui a resolução é
    // intervenção humana, e o README diz isso com estas palavras.
    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('pending')
    expect(await reservationStatusOf(environment, sagaId)).toBe('held')
    expect(await stockOf(environment, ABUNDANT.medicationId)).toEqual({ quantity: 40, reserved: 2 })

    expect(await deadLetters()).toEqual([sagaId])
  })

  it('publishes the stuck compensation to the same dead-letter exchange (orchestration)', async () => {
    await registerFaultPlan(services.pharmacy.baseUrl, [
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 2, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ConfirmDispensation', attempt: 3, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ReleaseReservation', attempt: 1, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ReleaseReservation', attempt: 2, fault: 'unavailable' },
      { sagaId: FIRST_ORCHESTRATED, step: 'ReleaseReservation', attempt: 3, fault: 'unavailable' },
    ])

    const answer = await orchestrate(prescriptionOf(ABUNDANT.medicationId, ABUNDANT.quantity))
    expect(answer.conclusion).toBeNull()
    expect(answer.compensationFailedAt).toBe('ReleaseReservation')

    const log = await orchestratedLog(environment, answer.sagaId)
    expect(log.filter((e) => e.outcome === 'compensation_failed').map((e) => e.step)).toEqual([
      'ReleaseReservation',
    ])
    expect(log.filter((e) => e.outcome === 'concluded')).toEqual([])
    expect(log.map((e) => e.step)).not.toContain('MarkPrescriptionUnfulfilled')

    expect((await prescriptionOfSaga(environment, answer.sagaId))?.status).toBe('pending')
    expect(await stockOf(environment, ABUNDANT.medicationId)).toEqual({ quantity: 40, reserved: 2 })

    // O registro só sai do outbox do mediador quando o relay dele roda — o
    // mesmo outbox transacional dos serviços, pela mesma razão: gravar
    // `compensation_failed` e publicar a DLQ têm de commitar juntos.
    await settle(services)
    expect(await deadLetters()).toEqual([answer.sagaId])
  })
})
