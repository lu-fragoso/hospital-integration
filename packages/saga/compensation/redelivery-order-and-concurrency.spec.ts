// OS TRÊS TESTES QUE NÃO ESTÃO NO ENUNCIADO DA §7.2 E SÃO ONDE OS BUGS REAIS
// MORAM.
//
// O plano os nomeia assim, e os três têm a mesma estrutura: eles não perguntam
// "a compensação roda?" — isso é a matriz — e sim "o que acontece quando o
// mundo se comporta como um broker de verdade se comporta?".
//
//   4. IDEMPOTÊNCIA DA COMPENSAÇÃO, por REENTREGA EXPLÍCITA. A mesma mensagem,
//      com o mesmo `eventId`, publicada de novo. Entrega duplicada é o
//      comportamento NORMAL de um outbox com confirmação em pelo menos uma
//      vez — está escrito em `outbox.ts` com estas palavras —, e uma
//      compensação aplicada duas vezes devolveria o DOBRO à prateleira.
//   5. INDEPENDÊNCIA DE ORDEM, com permutação PINADA. A mesma falha, com o
//      consumo entregue noutra ordem, tem de produzir o mesmo estado final. Se
//      não produzir, a coreografia tem uma dependência de ordem não declarada,
//      e isso é achado — vai para o ADR, não para um `.skip`.
//   6. CONCORRÊNCIA PELA ÚLTIMA UNIDADE, com interleaving pinado. Exatamente
//      UMA saga termina atendida, a outra compensa, e o estoque nunca fica
//      negativo. Sem este teste, "reserva" é uma palavra.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE OS TRÊS SÃO COREOGRAFADOS, e isso é declarado em vez de escondido.
//
// Os três perguntam sobre o que acontece ENTRE dois passos: uma entrega
// repetida, uma ordem trocada, duas sagas se cruzando. Na coreografia essa
// costura existe em produção — é a fila — e o teste a usa pelo caminho de
// produção, acionando o pump. Na orquestração o mediador conduz a saga inteira
// dentro de uma requisição, e pinar um interleaving entre duas sagas exigiria
// pausá-lo no meio: uma costura que o código de produção não tem, criada para
// o teste existir. Isso é um dublê com outro nome, e o plano proíbe.
//
// O QUE A ORQUESTRAÇÃO TEM NO LUGAR, e é conferido abaixo: a MESMA chave de
// deduplicação. `<sagaId>:<Step>` é o que o inbox reivindica nas duas
// variantes, porque quem reivindica é o COMANDO da Farmácia e do Prontuário, e
// o comando é o mesmo objeto nos dois caminhos.
//
// NENHUM `sleep`. NENHUMA INJEÇÃO PROBABILÍSTICA. NENHUM BARRAMENTO EM
// PROCESSO — a regra `compensation-specs-do-not-use-the-in-process-bus` do
// `dependency-cruiser` cobre este diretório.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import {
  localEnvironment,
  resetToSeed,
  INSUFFICIENT_STOCK_MEDICATION,
  INSUFFICIENT_STOCK_ON_HAND,
  type Environment,
} from '@hospital/persistence'
import { MAXIMUM_ATTEMPTS } from '../context.ts'
import {
  call,
  choreographedLog,
  clearFaultPlans,
  dispensationStatusOf,
  inboxClaimsOf,
  orchestratedLog,
  prescriptionOfSaga,
  publishedEventsOf,
  redeliver,
  registerFaultPlan,
  reservationStatusOf,
  settle,
  stockOf,
  overReserve,
  type PublishedEvent,
  type ServiceName,
} from '../testing/harness.ts'
import {
  startSagaServices,
  SAGA_TOPOLOGY_PREFIX,
  type StartedSagaServices,
} from '../testing/services.ts'
import {
  faultPlanOf,
  prescriptionBodyOf,
  scenarioOf,
  ABUNDANT_MEDICATION,
  ABUNDANT_ON_HAND,
  ORDINARY_PATIENT,
} from './scenarios.ts'

const environment: Environment = localEnvironment()

const FIRST_CHOREOGRAPHED = 'SAGA-00003'
const SECOND_CHOREOGRAPHED = 'SAGA-00004'
const FIRST_ORCHESTRATED = 'SAGA-O-00001'

const QUEUES = [
  `${SAGA_TOPOLOGY_PREFIX}ehr.saga-reactions`,
  `${SAGA_TOPOLOGY_PREFIX}pharmacy.saga-reactions`,
]

/** A linha S4 da matriz: o passo final nunca chega, e C3, C2, C1 rodam de trás para a frente. */
const S4 = scenarioOf('S4-C')

let services: StartedSagaServices
let broker: BrokerSession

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
  await clearFaultPlans(services)
  for (const queue of QUEUES) await broker.purge(queue)
  await broker.purge(broker.deadLetterQueue)
  await resetToSeed(environment)
})

async function choreograph(body: Record<string, unknown>): Promise<string> {
  const created = await call('POST', `${services.ehr.baseUrl}/prescriptions`, body)
  expect(created.status).toBe(201)
  return (created.body as { sagaId: string }).sagaId
}

/** A cadeia inteira de compensação da coreografia, por falha injetada em S4. */
async function compensateByFailingTheLastStep(order?: readonly ServiceName[]): Promise<{
  readonly sagaId: string
  readonly drives: number
  readonly handled: readonly string[]
  /** `<rodada> <serviço> <mensagens tratadas>`, uma linha por acionamento que moveu algo. */
  readonly schedule: readonly string[]
}> {
  await registerFaultPlan(services.ehr.baseUrl, faultPlanOf(S4.inject, FIRST_CHOREOGRAPHED))
  const sagaId = await choreograph(prescriptionBodyOf(S4.request))
  expect(sagaId).toBe(FIRST_CHOREOGRAPHED)
  const report = await settle(services, order === undefined ? {} : { order })
  expect(report.deadLettered).toEqual([])
  return {
    sagaId,
    drives: report.drives,
    handled: report.handled,
    schedule: report.trace.map(
      (step) => `${step.drive} ${step.service} handled=[${step.handled.join(',')}]`,
    ),
  }
}

function eventOf(
  events: readonly PublishedEvent[],
  eventType: string,
): PublishedEvent {
  const found = events.filter((event) => event.eventType === eventType)
  // Exatamente UM. Dois significaria que o efeito já aconteceu duas vezes, e o
  // teste de reentrega estaria medindo a segunda em vez da primeira.
  expect(found, `published ${eventType}`).toHaveLength(1)
  return found[0] as PublishedEvent
}

describe('4. the compensation is idempotent, proved by delivering the message again', () => {
  it('leaves the shelf at the literal value when C3 is redelivered to the pharmacy', async () => {
    const { sagaId } = await compensateByFailingTheLastStep()

    // O estado depois da compensação inteira: a prateleira EXATAMENTE como
    // estava antes da saga.
    expect(await stockOf(environment, ABUNDANT_MEDICATION)).toEqual(S4.stockAfter)

    const before = await choreographedLog(environment, sagaId)
    const releases = before.pharmacy.filter(
      (entry) => entry.step === 'ReleaseReservation' && entry.outcome === 'completed',
    )
    expect(releases).toHaveLength(1)

    // A REENTREGA. O mesmo envelope que o relay já publicou uma vez, com o
    // mesmo `eventId`, no mesmo exchange. `dispensation.cancelled` é o evento
    // a que a Farmácia reage executando C2 — ou seja, reentregá-lo é pedir que
    // ela solte a reserva uma SEGUNDA vez.
    const published = await publishedEventsOf('pharmacy_app', 'pharmacy', environment, sagaId)
    const cancelled = eventOf(published, 'dispensation.cancelled')
    await redeliver(broker, cancelled)
    const second = await settle(services)
    expect(second.deadLettered).toEqual([])

    // A PROVA DE QUE A REENTREGA ACONTECEU — e sem ela este teste passaria
    // igualmente se a mensagem nunca tivesse sido publicada de novo. O passo
    // rodou OUTRA VEZ e o log registra as duas execuções.
    const after = await choreographedLog(environment, sagaId)
    expect(
      after.pharmacy.filter(
        (entry) => entry.step === 'ReleaseReservation' && entry.outcome === 'completed',
      ),
    ).toHaveLength(2)

    // E O EFEITO NÃO ACONTECEU DUAS VEZES. O valor literal, nunca uma
    // desigualdade: `quantity` seria 42 e `reserved` seria 2 se a segunda
    // execução tivesse soltado de novo, e `> 0` passaria verde nos dois casos.
    expect(await stockOf(environment, ABUNDANT_MEDICATION)).toEqual({
      quantity: ABUNDANT_ON_HAND,
      reserved: 0,
    })

    // O mecanismo, por extenso: UMA reivindicação de inbox por passo, com a
    // chave `<sagaId>:<Step>` que o `.proto` declara.
    expect(await inboxClaimsOf('pharmacy_app', 'pharmacy', environment, sagaId)).toEqual([
      { consumer: 'pharmacy.cancel-dispensation', messageId: `${sagaId}:CancelDispensation` },
      { consumer: 'pharmacy.confirm-dispensation', messageId: `${sagaId}:ConfirmDispensation` },
      { consumer: 'pharmacy.release-reservation', messageId: `${sagaId}:ReleaseReservation` },
      { consumer: 'pharmacy.reserve-stock', messageId: `${sagaId}:ReserveStock` },
    ])

    // E nenhum evento novo nasceu da segunda execução: o efeito não aconteceu,
    // então não há fato novo a publicar.
    const republished = await publishedEventsOf('pharmacy_app', 'pharmacy', environment, sagaId)
    expect(
      republished.filter((event) => event.eventType === 'reservation.released'),
    ).toHaveLength(1)
  })

  it('leaves the prescription unfulfilled when C1 is redelivered to the EHR', async () => {
    const { sagaId } = await compensateByFailingTheLastStep()
    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('unfulfilled')

    const published = await publishedEventsOf('pharmacy_app', 'pharmacy', environment, sagaId)
    await redeliver(broker, eventOf(published, 'reservation.released'))
    const second = await settle(services)
    expect(second.deadLettered).toEqual([])

    const after = await choreographedLog(environment, sagaId)
    expect(
      after.ehr.filter(
        (entry) => entry.step === 'MarkPrescriptionUnfulfilled' && entry.outcome === 'completed',
      ),
    ).toHaveLength(2)

    expect((await prescriptionOfSaga(environment, sagaId))?.status).toBe('unfulfilled')
    expect(await inboxClaimsOf('ehr_app', 'ehr', environment, sagaId)).toEqual([
      {
        consumer: 'ehr.mark-prescription-unfulfilled',
        messageId: `${sagaId}:MarkPrescriptionUnfulfilled`,
      },
    ])
    // E o Prontuário publicou `prescription.unfulfilled` UMA vez. O prescritor
    // é notificado uma vez, não duas.
    const ehrEvents = await publishedEventsOf('ehr_app', 'ehr', environment, sagaId)
    expect(
      ehrEvents.filter((event) => event.eventType === 'prescription.unfulfilled'),
    ).toHaveLength(1)
  })

  it('claims the same key in the orchestration, which is why it needs no second mechanism', async () => {
    // A VARIANTE ORQUESTRADA DA MESMA PROTEÇÃO. O mediador chama a Farmácia
    // por gRPC e o Prontuário por REST; quem reivindica a chave é o COMANDO,
    // que é o mesmo objeto nos dois caminhos. Se a orquestração tivesse um
    // segundo mecanismo de "já vi isto", um dos dois deixaria de ser atômico.
    await registerFaultPlan(
      services.pharmacy.baseUrl,
      faultPlanOf('ConfirmDispensation', FIRST_ORCHESTRATED),
    )
    const answer = await call(
      'POST',
      `${services.orchestrator.baseUrl}/sagas/prescriptions`,
      prescriptionBodyOf({
        patientId: ORDINARY_PATIENT,
        medicationId: ABUNDANT_MEDICATION,
        quantity: S4.request.quantity,
      }),
    )
    expect((answer.body as { conclusion: string }).conclusion).toBe('compensated')

    expect(
      await inboxClaimsOf('pharmacy_app', 'pharmacy', environment, FIRST_ORCHESTRATED),
    ).toEqual([
      {
        consumer: 'pharmacy.release-reservation',
        messageId: `${FIRST_ORCHESTRATED}:ReleaseReservation`,
      },
      { consumer: 'pharmacy.reserve-stock', messageId: `${FIRST_ORCHESTRATED}:ReserveStock` },
    ])
    expect(await orchestratedLog(environment, FIRST_ORCHESTRATED)).not.toEqual([])
  })
})

describe('5. the choreography does not depend on the order the messages are consumed in', () => {
  /**
   * AS DUAS PERMUTAÇÕES, PINADAS.
   *
   * Quem decide qual fila é drenada antes é quem aciona o pump, porque
   * `QueueConsumer.drain()` puxa por `channel.get`. Trocar a ordem dos
   * endpoints troca o interleaving das entregas sem tocar em nada do sistema.
   * As duas são literais: uma ordem sorteada produziria uma suíte que às vezes
   * exercita a troca e às vezes não.
   */
  const FIRST_ORDER: readonly ServiceName[] = ['ehr', 'pharmacy', 'orchestrator']
  const SECOND_ORDER: readonly ServiceName[] = ['pharmacy', 'ehr', 'orchestrator']

  /**
   * O INTERLEAVING OBSERVADO, PINADO.
   *
   * Não é uma asserção sobre ordem de chegada no broker — o plano proíbe isso,
   * e com razão. É uma asserção sobre a ordem em que ESTE arquivo pediu as
   * mensagens: com os identificadores vindos de sequência e o pump acionado
   * explicitamente, a ordem é função da permutação e de nada mais. Se ela
   * mudar, alguma coisa mudou no sistema e este teste quer saber.
   */
  const PINNED_INTERLEAVINGS = {
    first: {
      drives: 4,
      schedule: [
        '1 ehr handled=[]',
        '1 pharmacy handled=[EVT-EHR-00001,EVT-PHA-00001]',
        '2 ehr handled=[EVT-PHA-00002]',
        '2 pharmacy handled=[EVT-EHR-00002,EVT-PHA-00003]',
        '3 ehr handled=[EVT-PHA-00004]',
      ] as readonly string[],
    },
    second: {
      // A MESMA SEQUÊNCIA DE MENSAGENS, UMA RODADA ADIANTE. A Farmácia é
      // acionada ANTES do Prontuário e por isso olha a fila antes de o fato a
      // que ela reage existir; ela trata as duas primeiras mensagens na rodada
      // 2 em vez de na 1, e tudo o que depende delas desliza junto.
      drives: 4,
      schedule: [
        '1 ehr handled=[]',
        '2 pharmacy handled=[EVT-EHR-00001,EVT-PHA-00001]',
        '2 ehr handled=[EVT-PHA-00002]',
        '3 pharmacy handled=[EVT-EHR-00002,EVT-PHA-00003]',
        '3 ehr handled=[EVT-PHA-00004]',
      ] as readonly string[],
    },
  }

  it('reaches the same final state under both pinned permutations', async () => {
    const first = await compensateByFailingTheLastStep(FIRST_ORDER)
    const firstState = {
      stock: await stockOf(environment, ABUNDANT_MEDICATION),
      prescription: (await prescriptionOfSaga(environment, first.sagaId))?.status,
      reservation: await reservationStatusOf(environment, first.sagaId),
      dispensation: await dispensationStatusOf(environment, first.sagaId),
      ehr: (await choreographedLog(environment, first.sagaId)).ehr
        .filter((entry) => entry.outcome === 'completed')
        .map((entry) => entry.step),
      pharmacy: (await choreographedLog(environment, first.sagaId)).pharmacy
        .filter((entry) => entry.outcome === 'completed')
        .map((entry) => entry.step),
    }

    // O mundo é devolvido ao seed ANTES da segunda corrida, de modo que os
    // identificadores de evento sejam os MESMOS nas duas. Sem isso as duas
    // listas de mensagens tratadas não seriam comparáveis.
    await clearFaultPlans(services)
    for (const queue of QUEUES) await broker.purge(queue)
    await resetToSeed(environment)

    const second = await compensateByFailingTheLastStep(SECOND_ORDER)
    const secondState = {
      stock: await stockOf(environment, ABUNDANT_MEDICATION),
      prescription: (await prescriptionOfSaga(environment, second.sagaId))?.status,
      reservation: await reservationStatusOf(environment, second.sagaId),
      dispensation: await dispensationStatusOf(environment, second.sagaId),
      ehr: (await choreographedLog(environment, second.sagaId)).ehr
        .filter((entry) => entry.outcome === 'completed')
        .map((entry) => entry.step),
      pharmacy: (await choreographedLog(environment, second.sagaId)).pharmacy
        .filter((entry) => entry.outcome === 'completed')
        .map((entry) => entry.step),
    }

    // O ESTADO FINAL É O MESMO — e é o literal da linha S4 da matriz.
    expect(secondState).toEqual(firstState)
    expect(firstState.stock).toEqual(S4.stockAfter)
    expect(firstState.prescription).toBe('unfulfilled')

    // E AS DUAS ORDENS DE FATO DIFERIRAM. Sem esta asserção o teste passaria
    // igualmente se as duas permutações produzissem exatamente o mesmo
    // interleaving — e aí ele não teria exercitado troca nenhuma. É o mesmo
    // guarda do controle negativo da matriz, aplicado a uma ordem em vez de a
    // uma variável de ambiente.
    //
    // AS MESMAS MENSAGENS, NA MESMA ORDEM RELATIVA, EM RODADAS DIFERENTES. A
    // cadeia desta saga é linear — cada passo reage ao fato que o anterior
    // publicou —, então nenhuma permutação consegue trocar a ordem em que as
    // mensagens são TRATADAS. O que ela troca é QUANDO: com a Farmácia
    // acionada antes do Prontuário, cada entrega espera uma rodada a mais,
    // porque o fato a que ela reage só foi publicado depois que ela já tinha
    // olhado a fila. É esta a diferença que o cronograma mostra e que a
    // contagem de rodadas confirma.
    expect(first.handled).toEqual(second.handled)
    expect(first.schedule).not.toEqual(second.schedule)
    expect({
      first: { drives: first.drives, schedule: first.schedule },
      second: { drives: second.drives, schedule: second.schedule },
    }).toEqual(PINNED_INTERLEAVINGS)
  })

})

describe('6. two sagas race for the last unit on the shelf, with a pinned interleaving', () => {
  it('fulfils exactly one, compensates the other, and never lets the stock go negative', async () => {
    // A ÚLTIMA UNIDADE. `MED-00003` tem UMA na prateleira, e as duas sagas
    // pedem UMA cada. O seed é a fonte do número — ele não está escrito aqui.
    expect(INSUFFICIENT_STOCK_ON_HAND).toBe(1)

    const body = prescriptionBodyOf({
      patientId: ORDINARY_PATIENT,
      medicationId: INSUFFICIENT_STOCK_MEDICATION,
      quantity: INSUFFICIENT_STOCK_ON_HAND,
    })

    // AS DUAS SAGAS SÃO ABERTAS ANTES DE QUALQUER MENSAGEM SE MOVER. É isto
    // que as põe em disputa: as duas `prescription.created` ficam na MESMA
    // fila da Farmácia, e o interleaving é o da fila — FIFO, drenada por
    // `channel.get`, uma de cada vez. Nenhum relógio, nenhuma corrida: a ordem
    // é consequência de quem foi publicado primeiro.
    const winner = await choreograph(body)
    const loser = await choreograph(body)
    expect([winner, loser]).toEqual([FIRST_CHOREOGRAPHED, SECOND_CHOREOGRAPHED])
    expect((await prescriptionOfSaga(environment, winner))?.status).toBe('pending')
    expect((await prescriptionOfSaga(environment, loser))?.status).toBe('pending')

    const report = await settle(services)
    expect(report.deadLettered).toEqual([])

    // EXATAMENTE UMA ATENDIDA, e é a primeira — a ordem é a da fila.
    expect((await prescriptionOfSaga(environment, winner))?.status).toBe('fulfilled')
    expect((await prescriptionOfSaga(environment, loser))?.status).toBe('unfulfilled')
    expect(await reservationStatusOf(environment, winner)).toBe('consumed')
    expect(await reservationStatusOf(environment, loser)).toBeNull()
    expect(await dispensationStatusOf(environment, winner)).toBe('confirmed')

    // O ESTOQUE, LITERAL: a unidade saiu da prateleira uma vez só.
    expect(await stockOf(environment, INSUFFICIENT_STOCK_MEDICATION)).toEqual({
      quantity: 0,
      reserved: 0,
    })

    // E A PERDEDORA RECUSOU UMA VEZ, não três: estoque insuficiente é RECUSA
    // DE REGRA, e o estado do mundo não muda entre uma tentativa e a seguinte.
    const loserLog = await choreographedLog(environment, loser)
    expect(
      loserLog.pharmacy.filter((entry) => entry.outcome === 'failed').map((entry) => entry.step),
    ).toEqual(['ReserveStock'])
    expect(
      loserLog.ehr.filter((entry) => entry.outcome === 'completed').map((entry) => entry.step),
    ).toEqual(['CreatePrescription', 'MarkPrescriptionUnfulfilled'])
    expect(MAXIMUM_ATTEMPTS).toBe(3)
  })

  it('refuses an over-reservation at the DATABASE, which is where the race actually stops', async () => {
    // "O estoque nunca fica negativo" é uma afirmação sobre o BANCO, não sobre
    // a aplicação: a aplicação pode ter um defeito, a restrição não negocia.
    // `23514` é `check_violation`, e o SQLSTATE é o contrato — o texto da
    // mensagem muda com o idioma do servidor, como a recusa `42501` da §7.3.
    const refusal = await overReserve(environment, INSUFFICIENT_STOCK_MEDICATION)
    expect(refusal).toEqual({ refused: true, sqlstate: '23514' })
  })
})
