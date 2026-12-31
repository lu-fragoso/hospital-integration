// A PROJEÇÃO, CONTRA O POSTGRES E O RABBITMQ DE VERDADE.
//
// Não há dublê nenhum neste arquivo, e a ausência é a decisão de sempre: a
// terceira falha que este projeto já cometeu foi "suíte verde com o servidor
// quebrado", e a versão local dela seria um modelo de leitura verde sobre um
// barramento em processo enquanto a fila, o binding e as permissões estão
// erradas. Os testes FALHAM se a infraestrutura não estiver de pé; eles não
// viram `skip`.
//
// ───────────────────────────────────────────────────────────────────────────
// OS QUATRO QUE IMPORTAM, e cada um responde a uma armadilha nomeada:
//
//   1. A INCONSISTÊNCIA EXISTE. Publicado o fato e NÃO acionado o consumidor,
//      `eventsBehind > 0` e a resposta é a anterior. A armadilha é a sexta do
//      plano — "consistência eventual demonstrada com uma leitura que está
//      sempre fresca" —, e a defesa é a ORDEM: este arquivo olha antes de
//      acionar, sempre.
//   2. ELA CONVERGE, e só depois de o consumidor ser acionado.
//   3. O REPROCESSAMENTO reconstrói o mesmo modelo, com a tabela ESVAZIADA no
//      meio e uma linha envenenada que não sobrevive. Sem isto, CQRS é cache.
//   4. A REENTREGA não duplica nada: o outbox entrega pelo menos uma vez, e o
//      inbox é o que torna isso suportável.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { connectAs, localEnvironment, resetToSeed, type Environment } from '@hospital/persistence'
import {
  brokerUrlFromEnvironment,
  BrokerSession,
  CountingClock,
  type PendingEvent,
} from '@hospital/messaging'
import { startReadModel, type StartedReadModel } from './service.ts'
import {
  applyPending,
  assertProjectable,
  journalPosition,
  rebuild,
  readModelQueue,
  NotProjectable,
  PROJECTED_EVENTS,
  READ_MODEL_QUEUE_BASE,
  UnknownEntry,
} from './projections/patient-history.ts'
import { patientHistory } from './queries.ts'

/**
 * A topologia deste arquivo, isolada da do compose, da do benchmark e da da
 * bancada do gateway. Sem o prefixo, o que este arquivo publicasse chegaria à
 * fila da instância que o `docker compose` sobe.
 */
const TOPOLOGY_PREFIX = 'readmodel-spec.'
const PORT = 4870
const PATIENT = 'PAT-0001'

const base = localEnvironment()
const environment: Environment = {
  ...base,
  HOSPITAL_TOPOLOGY_PREFIX: TOPOLOGY_PREFIX,
  READMODEL_HTTP_PORT: String(PORT),
  // SEM TLS nesta bancada, como nas outras: `readTlsMaterial` devolve `null`
  // com a variável ausente, e o processo atende em texto claro — declarado.
  HOSPITAL_TLS_DIR: '',
}

const QUEUE = readModelQueue(environment)

let service: StartedReadModel
let broker: BrokerSession

/** O relógio do `received_at` do inbox. Injetado, como em todo lugar. */
const clock = CountingClock.from('2026-05-01T09:00:00.000Z')

beforeAll(async () => {
  broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), TOPOLOGY_PREFIX)
  await broker.declareExchange()
  await broker.declareDeadLetter()
  await broker.declareQueue({ queue: QUEUE, routingKeys: PROJECTED_EVENTS, deadLetter: true })
  service = await startReadModel(environment, { clock })
})

afterAll(async () => {
  await service.stop()
  await broker.purge(QUEUE)
  await broker.close()
  await resetToSeed(localEnvironment())
})

beforeEach(async () => {
  await resetToSeed(localEnvironment())
  await broker.purge(QUEUE)
})

let nextEvent = 0

/** Um envelope publicado no exchange de verdade, com identificador de sequência. */
function event(
  eventType: (typeof PROJECTED_EVENTS)[number],
  payload: Record<string, unknown>,
  eventId?: string,
): PendingEvent {
  nextEvent += 1
  return {
    eventId: eventId ?? `EVT-SPEC-${String(nextEvent).padStart(5, '0')}`,
    eventType,
    correlationId: 'SAGA-SPEC',
    occurredAt: '2026-05-01T09:00:00.000Z',
    payloadVersion: 1,
    payload,
    sequence: String(nextEvent),
  }
}

async function publish(...events: readonly PendingEvent[]): Promise<void> {
  const publisher = broker.publisher()
  for (const entry of events) await publisher.publish(entry)
}

function created(prescriptionId: string, patientId = PATIENT): PendingEvent {
  return event('prescription.created', {
    prescriptionId,
    patientId,
    prescriberCrm: 'CRM/MG 100001',
    lines: [{ medicationId: 'MED-00001', quantity: 2 }],
  })
}

function dispensed(prescriptionId: string, dispensationId: string): PendingEvent {
  return event('dispensation.confirmed', {
    dispensationId,
    reservationId: 'RSV-00001',
    prescriptionId,
  })
}

function fulfilled(prescriptionId: string, dispensationId: string): PendingEvent {
  return event('prescription.fulfilled', { prescriptionId, dispensationId })
}

async function answer(): Promise<readonly string[]> {
  const view = await patientHistory(service.database, PATIENT)
  return view.entries.map((entry) => `${entry.kind}:${entry.entryId}:${entry.status}:${entry.linkedId ?? '-'}`)
}

describe('the queue and the binding are the projection, declared on startup', () => {
  it('binds exactly the seven events the projection applies', () => {
    expect([...PROJECTED_EVENTS]).toEqual([
      'prescription.created',
      'prescription.fulfilled',
      'prescription.unfulfilled',
      'dispensation.confirmed',
      'dispensation.cancelled',
      'exam.requested',
      'exam.reported',
    ])
    expect(service.queue).toBe(`${TOPOLOGY_PREFIX}${READ_MODEL_QUEUE_BASE}`)
  })

  it('starts BEHIND the seeded journal, which is what a fresh migration leaves', async () => {
    // A migration 017 escreve os SEIS fatos de seed no journal e NÃO escreve
    // linha nenhuma na tabela de resposta. O modelo nasce atrasado, e a
    // propriedade desta fase aparece antes do primeiro evento de verdade: um
    // `yarn db:migrate` deixa um histórico VAZIO até alguém acionar a
    // projeção.
    const position = await journalPosition(service.database)
    expect(position.head).toBe(6)
    expect(position.applied).toBe(0)
    expect(await answer()).toEqual([])
    expect((await service.status()).eventsBehind).toBe(6)

    // E ele converge, pelo mesmo caminho de sempre.
    await service.drive()
    expect((await service.status()).eventsBehind).toBe(0)
    expect(await answer()).toEqual([
      'exam:EXM-00001:resulted:RPT-00001',
      'exam:EXM-00002:collected:-',
      'prescription:PRE-00001:pending:-',
    ])
  })
})

describe('THE INCONSISTENCY EXISTS: published and not driven, the model is behind', () => {
  it('is behind by the published events, and the answer does not know them', async () => {
    // A ORDEM DESTE TESTE É A DEMONSTRAÇÃO. Acionar o consumidor antes de
    // olhar deixaria tudo verde sobre um modelo sempre fresco — que é
    // exatamente a armadilha que ele existe para impedir.
    await service.drive()
    const quiet = await service.status()
    expect(quiet.eventsBehind).toBe(0)
    const before = await answer()
    expect(before).toContain('prescription:PRE-00001:pending:-')
    expect(before.some((entry) => entry.includes('PRE-09001'))).toBe(false)

    await publish(created('PRE-09001'), dispensed('PRE-09001', 'DSP-09001'))

    const behind = await service.status()
    expect(behind.eventsBehind).toBe(2)
    expect(behind.queueDepth).toBe(2)
    expect(await answer()).toEqual(before)
  })

  it('AND CONVERGES, but only when the consumer is driven', async () => {
    await service.drive()
    await publish(
      created('PRE-09002'),
      dispensed('PRE-09002', 'DSP-09002'),
      fulfilled('PRE-09002', 'DSP-09002'),
    )
    expect((await service.status()).eventsBehind).toBe(3)

    const report = await service.drive()
    expect(report.projection.applied).toBe(3)
    expect((await service.status()).eventsBehind).toBe(0)
    expect(await answer()).toContain('prescription:PRE-09002:fulfilled:DSP-09002')
  })

  it('CONSTRUCTED FAILURE: the lag is what a synchronous projection would NOT have', async () => {
    // A mutação equivalente é "aplicar a projeção dentro da escrita". Aqui ela
    // é construída do lado de fora: acionar o consumidor ANTES de medir faz o
    // atraso desaparecer, e é por isso que a ordem dos dois testes acima é a
    // prova e não um detalhe.
    await service.drive()
    await publish(created('PRE-09003'))
    await service.drive()
    expect((await service.status()).eventsBehind).toBe(0)
    expect(await answer()).toContain('prescription:PRE-09003:pending:-')
  })
})

describe('REDELIVERY does not duplicate anything', () => {
  it('applies the same event once, however many times the broker delivers it', async () => {
    await service.drive()
    const once = created('PRE-09004')
    await publish(once, once, once)
    const report = await service.drive()

    // TRÊS entregas, UMA entrada de journal. A chave é o `eventId` do
    // envelope, e o inbox é quem a guarda.
    expect(report.handled).toHaveLength(3)
    expect(report.projection.applied).toBe(1)
    const rows = await answer()
    expect(rows.filter((entry) => entry.includes('PRE-09004'))).toHaveLength(1)
  })

  it('and a second apply with nothing new moves nothing', async () => {
    await service.drive()
    const idle = await applyPending(service.database)
    expect(idle.applied).toBe(0)
  })
})

describe('THE ORDER THE PROJECTION NEEDS IS CAUSAL, and a break in it fails loudly', () => {
  it('refuses a fact about an entry it has never seen, instead of silently doing nothing', async () => {
    // O ACHADO DESTA FASE, e ele veio de um teste que ia provar o contrário.
    //
    // A projeção NÃO é indiferente à ordem de chegada, e não pode ser: para
    // criar a linha de uma prescrição é preciso o `patient_id`, e
    // `dispensation.confirmed` é publicado pela FARMÁCIA, que não sabe o que é
    // um paciente. É a MESMA ausência que faz o fan-out ter duas rodadas.
    //
    // O que o modelo de leitura compra não é a eliminação dessa dependência —
    // é pagá-la UMA VEZ, no lado de escrita, em vez de a cada leitura.
    //
    // E quando ela quebrar, isto falha alto: um `UPDATE` que não acerta linha
    // nenhuma deixaria o modelo silenciosamente errado.
    await service.drive()
    await publish(dispensed('PRE-09005', 'DSP-09005'))
    await expect(service.drive()).rejects.toThrow(UnknownEntry)
    // E a entrada FICA no journal: ela chegou, foi deduplicada e guardada. O
    // que não aconteceu foi a aplicação, e é por isso que o modelo continua
    // atrasado em vez de ficar errado.
    expect((await service.status()).eventsBehind).toBeGreaterThan(0)
    expect((await answer()).some((entry) => entry.includes('PRE-09005'))).toBe(false)
  })

  it('CONTROL: the same two facts in the causal order apply without complaint', async () => {
    // Sem este controle, a recusa acima poderia significar "esta projeção
    // recusa tudo". A ordem causal — criar, depois dispensar — é a que o
    // sistema real produz, e ela passa.
    await service.drive()
    await publish(created('PRE-09006'), dispensed('PRE-09006', 'DSP-09006'))
    const report = await service.drive()
    expect(report.projection.applied).toBe(2)
    expect(await answer()).toContain('prescription:PRE-09006:pending:DSP-09006')
  })

  it('and the happy path of the real system never produces the inverse order', async () => {
    // A razão pela qual a dependência acima é suportável: a Farmácia só
    // confirma uma dispensação DEPOIS de o Prontuário ter publicado a
    // prescrição, porque é esse evento que aciona a reserva. A causalidade é
    // a garantia, e ela é do desenho da saga — não do broker.
    //
    // A evidência executável disso é `benchmark/patient-history/`, que roda o
    // caminho inteiro contra três processos e um broker de verdade e publica
    // `staleness.afterDrivingTheConsumer.agreesWithThePrivilegedQuery`.
    await service.drive()
    await publish(
      created('PRE-09007'),
      dispensed('PRE-09007', 'DSP-09007'),
      fulfilled('PRE-09007', 'DSP-09007'),
    )
    await service.drive()
    expect(await answer()).toContain('prescription:PRE-09007:fulfilled:DSP-09007')
  })
})

describe('REPROCESSING: without this, CQRS is a cache', () => {
  it('empties the table, replays the journal and produces the same rows', async () => {
    await service.drive()
    await publish(
      created('PRE-09007'),
      dispensed('PRE-09007', 'DSP-09007'),
      fulfilled('PRE-09007', 'DSP-09007'),
    )
    await service.drive()
    const before = await answer()
    const position = await journalPosition(service.database)

    const report = await rebuild(service.database)

    // O CAMPO QUE SEPARA A PROVA DO TEATRO. A projeção é idempotente: um
    // reprocessamento que reaplicasse por cima das linhas antigas devolveria
    // o mesmo resultado sem nunca ter reconstruído nada.
    expect(report.rowsAfterClear).toBe(0)
    expect(report.rowsBefore).toBeGreaterThan(0)
    expect(report.rowsAfterReplay).toBe(report.rowsBefore)
    expect(report.journalEntriesReplayed).toBe(position.head)
    expect(report.appliedPositionAfter).toBe(position.head)
    expect(await answer()).toEqual(before)
  })

  it('kills a row that no journal entry can produce', async () => {
    // A segunda metade da defesa, e a que não depende de contar linhas. Uma
    // linha escrita direto na tabela tem de SUMIR: um reprocessamento que só
    // reaplicasse a deixaria lá.
    await service.drive()
    const client = await connectAs('readmodel_app', localEnvironment())
    try {
      await client.query(
        `INSERT INTO readmodel.patient_history (kind, entry_id, patient_id, status, linked_id)
         VALUES ('prescription', 'PRE-00000', $1, 'pending', NULL)`,
        [PATIENT],
      )
    } finally {
      await client.end()
    }
    expect((await answer()).some((entry) => entry.includes('PRE-00000'))).toBe(true)

    await rebuild(service.database)
    expect((await answer()).some((entry) => entry.includes('PRE-00000'))).toBe(false)
  })

  it('CONSTRUCTED FAILURE: a rebuild that skipped the clear would be green anyway', async () => {
    // A MUTAÇÃO, CONSTRUÍDA AQUI EM VEZ DE DESCRITA. Reaplicar o journal SEM
    // esvaziar devolve exatamente as mesmas linhas — a projeção é idempotente
    // —, e é por isso que `rowsAfterClear` existe: ele é a única coisa que
    // distingue uma reconstrução de uma reaplicação.
    await service.drive()
    const before = await answer()
    await sql`UPDATE projection_state SET applied_position = 0 WHERE projection = 'patient_history'`
      .execute(service.database)
    const reapplied = await applyPending(service.database)
    expect(reapplied.applied).toBeGreaterThan(0)
    // Mesmo resultado, sem ter esvaziado nada: verde pelo motivo errado.
    expect(await answer()).toEqual(before)
  })
})

describe('the projection refuses what it cannot apply, before it reaches the journal', () => {
  it('refuses an event type outside the seven, naming the count', () => {
    // Um tipo fora da lista só chega se o binding da fila e `PROJECTED_EVENTS`
    // discordarem. A projeção para em vez de confirmar uma mensagem que
    // ninguém aplicou: uma fila ligada a um evento que ninguém aplica enche
    // para sempre.
    expect(() =>
      assertProjectable({
        eventId: 'EVT-SPEC-X',
        eventType: 'stock.reserved',
        correlationId: 'SAGA-SPEC',
        occurredAt: '2026-05-01T09:00:00.000Z',
        payloadVersion: 1,
        payload: { reservationId: 'RSV-1', prescriptionId: 'PRE-1', lines: [] },
      }),
    ).toThrow(NotProjectable)
  })

  it('refuses a malformed payload with the SAME parser the publisher ran', () => {
    // Duas validações do mesmo payload seriam duas chances de divergir. Aqui o
    // contrato é o mesmo dos dois lados, e um payload que o publicador jamais
    // teria gravado não entra no journal — um journal com uma linha
    // irreprocessável é um journal que não reconstrói nada.
    expect(() =>
      assertProjectable({
        eventId: 'EVT-SPEC-Y',
        eventType: 'prescription.created',
        correlationId: 'SAGA-SPEC',
        occurredAt: '2026-05-01T09:00:00.000Z',
        payloadVersion: 1,
        payload: { prescriptionId: 'PRE-1' },
      }),
    ).toThrow()
  })

  it('CONTROL: a well-formed envelope of a projected type passes', () => {
    const parsed = assertProjectable({
      eventId: 'EVT-SPEC-Z',
      eventType: 'exam.reported',
      correlationId: 'EXM-00001',
      occurredAt: '2026-05-01T09:00:00.000Z',
      payloadVersion: 1,
      payload: {
        examId: 'EXM-00001',
        patientId: PATIENT,
        reportId: 'RPT-00001',
        reportedOn: '2026-01-06',
      },
    })
    expect(parsed.eventType).toBe('exam.reported')
    expect(parsed.payload['reportId']).toBe('RPT-00001')
  })
})
