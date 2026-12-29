// O OUTBOX, O INBOX E O BROKER — contra o Postgres e o RabbitMQ DE VERDADE.
//
// Não há dublê nenhum neste arquivo, e a ausência é a decisão: a terceira
// falha que este projeto já cometeu foi "suíte verde com o servidor quebrado",
// e a versão local dela seria toda a mensageria verde sobre um barramento em
// processo enquanto a fiação do broker está errada.
//
// Os testes FALHAM se a infraestrutura não estiver de pé. Eles não viram
// `skip`: um teste de integração que se desliga sozinho quando falta
// infraestrutura é como 27 testes ficam verdes com o servidor respondendo 500.
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  databaseFor,
  localEnvironment,
  poolAs,
  resetToSeed,
} from '@hospital/persistence'
import { EXCHANGE } from '@hospital/contracts'
import { CountingClock } from './clock.ts'
import { CountingIdFactory, SequenceIdFactory } from './identity.ts'
import { appendToOutbox, readPendingOutbox, OutboxRelay, type EventPublisher, type PendingEvent } from './outbox.ts'
import { claimMessage, countProcessed, processOnce } from './inbox.ts'
import { BrokerSession, brokerUrlFromEnvironment, topologyPrefixOf } from './broker.ts'
import { QueueConsumer, readDelivery } from './consumer.ts'
import { MessagingPump, PumpDidNotSettle } from './pump.ts'

const environment = localEnvironment()
const pool = poolAs('ehr_app', environment)
const database = databaseFor<Record<string, never>>('ehr_app', pool, environment)

/** A topologia deste arquivo, isolada da do compose: ver `topologyPrefixOf`. */
const TOPOLOGY_PREFIX = 'test.'
const QUEUE = 'test.messaging-spec'

// A sessão de broker abre num `beforeAll` e não no topo do módulo: o
// repositório compila para CommonJS (é o require-hook do swc que o carrega), e
// `await` de primeiro nível não existe lá. O `yarn build` recusa, e é o lugar
// certo para descobrir.
let broker: BrokerSession

beforeAll(async () => {
  broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), TOPOLOGY_PREFIX)
  await broker.declareExchange()
  await broker.declareQueue({ queue: QUEUE, routingKeys: ['prescription.created'] })
})

afterAll(async () => {
  await broker.purge(QUEUE)
  await broker.close()
  await database.destroy()
})

beforeEach(async () => {
  await resetToSeed(environment)
  await broker.purge(QUEUE)
})

function record(eventId: string, occurredAt = '2026-03-01T09:00:00.000Z') {
  return {
    eventId,
    eventType: 'prescription.created' as const,
    correlationId: 'SAGA-00009',
    occurredAt,
    payloadVersion: 1,
    payload: {
      prescriptionId: 'PRE-09001',
      patientId: 'PAT-0001',
      prescriberCrm: 'CRM/MG 100001',
      lines: [{ medicationId: 'MED-00001', quantity: 2 }],
    },
  }
}

/** Um publicador que CONTA e pode ser mandado falhar. Só para o relay. */
function recordingPublisher(): EventPublisher & {
  readonly published: PendingEvent[]
  fail: boolean
} {
  const published: PendingEvent[] = []
  return {
    published,
    fail: false,
    publish(event: PendingEvent): Promise<void> {
      if (this.fail) return Promise.reject(new Error('the broker refused this publish'))
      published.push(event)
      return Promise.resolve()
    },
  }
}

describe('the outbox writes inside the caller transaction', () => {
  it('stores an event and reads it back as pending, instant included', async () => {
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00001'))
    })
    const pending = await readPendingOutbox(database, 10)
    expect(pending.map((event) => event.eventId)).toEqual(['EVT-TEST-00001'])
    expect(pending[0]?.occurredAt).toBe('2026-03-01T09:00:00.000Z')
    expect(pending[0]?.payload).toEqual(record('EVT-TEST-00001').payload)
  })

  it('CONSTRUCTED FAILURE: returns them in NUMERIC order across a digit boundary', async () => {
    // A REGRESSÃO QUE ESTE TESTE FECHA, e ela não foi imaginada: foi
    // encontrada pelo artefato da §7.3 regenerando diferente numa base fria.
    //
    // A consulta selecionava `sequence::text AS sequence` e ordenava por
    // `sequence`. O Postgres resolve `ORDER BY` contra os APELIDOS DE SAÍDA
    // antes das colunas da tabela, então a ordenação virou textual: `'10'`
    // antes de `'9'`. Com o contador de um dígito tudo parecia certo; ao
    // cruzar a dezena, o relay publicava `dispensation.confirmed` ANTES de
    // `stock.reserved`.
    //
    // Três linhas atravessando a dezena, e a ordem devolvida tem de ser a
    // numérica. Com o defeito, este teste fica vermelho.
    await sql`ALTER TABLE outbox ALTER COLUMN sequence RESTART WITH 8`.execute(database)
    await database.transaction().execute(async (transaction) => {
      for (const n of [8, 9, 10]) {
        await appendToOutbox(transaction, record(`EVT-ORDER-000${n}`))
      }
    })
    const pending = await readPendingOutbox(database, 10)
    expect(pending.map((event) => event.eventId)).toEqual([
      'EVT-ORDER-0008',
      'EVT-ORDER-0009',
      'EVT-ORDER-00010',
    ])
    expect(pending.map((event) => event.sequence)).toEqual(['8', '9', '10'])
  })

  it('writes nothing when the caller transaction rolls back', async () => {
    // É o ponto inteiro do padrão: o evento e o estado commitam juntos ou não
    // commitam. Se esta asserção caísse, haveria evento sem estado.
    await expect(
      database.transaction().execute(async (transaction) => {
        await appendToOutbox(transaction, record('EVT-TEST-00002'))
        throw new Error('the business rule refused')
      }),
    ).rejects.toThrow('the business rule refused')
    expect(await readPendingOutbox(database, 10)).toHaveLength(0)
  })
})

describe('the relay publishes only when it is ticked', () => {
  it('PUBLISHES NOTHING before the tick', async () => {
    // A armadilha que este teste fecha: um outbox que "funciona" porque algum
    // temporizador rodou por acidente. Aqui o publicador é observado ANTES do
    // tick, e ele tem de estar vazio.
    const publisher = recordingPublisher()
    const relay = new OutboxRelay(database, publisher, CountingClock.from('2026-03-01T09:00:00.000Z'))
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00003'))
    })
    expect(publisher.published).toHaveLength(0)
    expect(await readPendingOutbox(database, 10)).toHaveLength(1)

    const tick = await relay.tick()
    expect(tick.published).toEqual(['EVT-TEST-00003'])
    expect(publisher.published.map((event) => event.eventId)).toEqual(['EVT-TEST-00003'])
  })

  it('does not publish the same event twice', async () => {
    const publisher = recordingPublisher()
    const relay = new OutboxRelay(database, publisher, CountingClock.from('2026-03-01T09:00:00.000Z'))
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00004'))
    })
    await relay.tick()
    const second = await relay.tick()
    expect(second.published).toEqual([])
    expect(publisher.published).toHaveLength(1)
  })

  it('leaves the row pending when the publish fails', async () => {
    // Publicar e marcar estão na MESMA transação: uma publicação que falha
    // derruba a marca junto, e o evento continua pendente para a próxima
    // passada. É a marca estar dentro da transação que dá essa garantia — não
    // a ordem entre as duas. Ver o comentário de `tick`.
    const publisher = recordingPublisher()
    publisher.fail = true
    const relay = new OutboxRelay(database, publisher, CountingClock.from('2026-03-01T09:00:00.000Z'))
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00005'))
    })
    await expect(relay.tick()).rejects.toThrow(/refused this publish/)
    expect(await readPendingOutbox(database, 10)).toHaveLength(1)
  })

  it('reports that more work remains when the batch is full', async () => {
    const publisher = recordingPublisher()
    const relay = new OutboxRelay(database, publisher, CountingClock.from('2026-03-01T09:00:00.000Z'), {
      batchSize: 2,
    })
    await database.transaction().execute(async (transaction) => {
      for (const n of [1, 2, 3]) {
        await appendToOutbox(transaction, record(`EVT-TEST-0001${n}`))
      }
    })
    const first = await relay.tick()
    expect(first.published).toHaveLength(2)
    expect(first.more).toBe(true)
    const drained = await relay.drain()
    expect(drained).toHaveLength(1)
  })

  it('refuses a batch that is not a batch', () => {
    expect(
      () =>
        new OutboxRelay(database, recordingPublisher(), CountingClock.from('2026-03-01T09:00:00.000Z'), {
          batchSize: 0,
        }),
    ).toThrow(/not a batch/)
  })
})

describe('the inbox claims a message once', () => {
  it('claims on the first call and refuses the second', async () => {
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z')
    const first = await database
      .transaction()
      .execute((transaction) => claimMessage(transaction, 'c', 'M-1', clock))
    const second = await database
      .transaction()
      .execute((transaction) => claimMessage(transaction, 'c', 'M-1', clock))
    expect(first.claimed).toBe(true)
    expect(second.claimed).toBe(false)
    expect(await countProcessed(database, 'c')).toBe(1)
  })

  it('lets two different consumers each see the same message once', async () => {
    // A chave é (consumer, message_id). Com a chave só no id, o segundo
    // consumidor acharia que já tinha processado e o efeito dele nunca
    // aconteceria.
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z')
    const one = await database
      .transaction()
      .execute((transaction) => claimMessage(transaction, 'one', 'M-2', clock))
    const other = await database
      .transaction()
      .execute((transaction) => claimMessage(transaction, 'other', 'M-2', clock))
    expect([one.claimed, other.claimed]).toEqual([true, true])
  })

  it('runs the effect once and reports that the second call did nothing', async () => {
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z')
    let runs = 0
    const effect = async (): Promise<string> => {
      runs += 1
      return 'applied'
    }
    const first = await database
      .transaction()
      .execute((transaction) => processOnce(transaction, 'c', 'M-3', clock, effect))
    const second = await database
      .transaction()
      .execute((transaction) => processOnce(transaction, 'c', 'M-3', clock, effect))
    expect(first).toEqual({ applied: true, value: 'applied' })
    expect(second).toEqual({ applied: false, value: null })
    expect(runs).toBe(1)
  })

  it('leaves no claim when the effect fails, so the message can be retried', async () => {
    // A marca e o efeito commitam juntos. Se a marca sobrevivesse à falha do
    // efeito, a mensagem seria confirmada sem que nada tivesse acontecido —
    // e nada reclamaria nunca.
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z')
    await expect(
      database.transaction().execute((transaction) =>
        processOnce(transaction, 'c', 'M-4', clock, () => {
          throw new Error('the effect failed')
        }),
      ),
    ).rejects.toThrow('the effect failed')
    expect(await countProcessed(database, 'c')).toBe(0)
  })

  it('refuses a claim without a consumer or without a message id', async () => {
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z')
    await expect(
      database.transaction().execute((transaction) => claimMessage(transaction, '', 'M-5', clock)),
    ).rejects.toThrow(/needs both/)
  })
})

describe('identity comes from a sequence, never from a draw', () => {
  it('reads the sequence of the connected role and pads the number', async () => {
    const factory = new SequenceIdFactory('event_number', 'EVT-EHR-', 5)
    const first = await database.transaction().execute((transaction) => factory.next(transaction))
    const second = await database.transaction().execute((transaction) => factory.next(transaction))
    expect([first, second]).toEqual(['EVT-EHR-00001', 'EVT-EHR-00002'])
  })

  it('refuses a sequence name that is not a name, so nothing is interpolated into SQL', () => {
    expect(() => new SequenceIdFactory("x'; DROP TABLE outbox; --", 'X-', 5)).toThrow(
      /not a sequence name/,
    )
    expect(() => new SequenceIdFactory('event_number', '', 5)).toThrow(/no prefix/)
    expect(() => new SequenceIdFactory('event_number', 'X-', 0)).toThrow(/not a width/)
  })

  it('counts in memory for the tests that open no database', async () => {
    const factory = new CountingIdFactory('T-', 3)
    expect([await factory.next(), await factory.next()]).toEqual(['T-001', 'T-002'])
    expect(factory.count).toBe(2)
  })
})

describe('the broker is the real one', () => {
  it('publishes with confirmation and the message arrives in the bound queue', async () => {
    const relay = new OutboxRelay(
      database,
      broker.publisher(),
      CountingClock.from('2026-03-01T09:00:00.000Z'),
    )
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00020'))
    })
    expect(await broker.depth(QUEUE)).toBe(0)
    await relay.tick()
    expect(await broker.depth(QUEUE)).toBe(1)

    const message = await broker.fetch(QUEUE)
    expect(message).not.toBeNull()
    if (message === null) throw new Error('unreachable')
    expect(message.fields.exchange).toBe(broker.exchange)
    expect(message.fields.routingKey).toBe('prescription.created')
    expect(message.properties.messageId).toBe('EVT-TEST-00020')
    const delivered = readDelivery(
      message.content,
      message.fields.routingKey,
      message.properties.messageId,
    )
    expect(delivered.messageId).toBe('EVT-TEST-00020')
    expect(delivered.byteLength).toBe(message.content.byteLength)
    broker.ack(message)
    expect(await broker.depth(QUEUE)).toBe(0)
  })

  it('answers null instead of waiting when the queue is empty', async () => {
    // É o que substitui o `sleep`: perguntar e receber "não tem" é o que faz
    // "drenar até vazio" terminar por exaustão.
    expect(await broker.fetch(QUEUE)).toBeNull()
  })

  it('refuses a queue declared with no routing key', async () => {
    await expect(broker.declareQueue({ queue: 'test.unbound', routingKeys: [] })).rejects.toThrow(
      /bound to nothing/,
    )
  })

  it('reads the topology prefix from the environment and refuses a bad one', () => {
    expect(topologyPrefixOf({})).toBe('')
    expect(topologyPrefixOf({ HOSPITAL_TOPOLOGY_PREFIX: 'benchmark.' })).toBe('benchmark.')
    expect(() => topologyPrefixOf({ HOSPITAL_TOPOLOGY_PREFIX: 'a b' })).toThrow(/may only contain/)
  })

  it('names the exchange with the prefix, so two topologies never cross', () => {
    // A metade do problema que só apareceu no `docker compose up`: com o
    // exchange compartilhado, tudo o que a suíte publica chega também à fila
    // da instância do compose.
    expect(broker.exchange).toBe(`${TOPOLOGY_PREFIX}${EXCHANGE}`)
  })
})

describe('a delivery whose two identities disagree is refused', () => {
  it('accepts the delivery when the AMQP messageId and the envelope agree', () => {
    const body = Buffer.from(JSON.stringify({ eventId: 'EVT-1' }), 'utf8')
    expect(readDelivery(body, 'prescription.created', 'EVT-1').messageId).toBe('EVT-1')
  })

  it('REFUSES it when they disagree, because deduplication would use the wrong key', () => {
    const body = Buffer.from(JSON.stringify({ eventId: 'EVT-1' }), 'utf8')
    expect(() => readDelivery(body, 'prescription.created', 'EVT-2')).toThrow(/disagree/)
  })

  it('refuses a body that is not an object, array included', () => {
    expect(() => readDelivery(Buffer.from('[]', 'utf8'), 'k', undefined)).toThrow(
      /the message body must be an object/,
    )
    expect(() => readDelivery(Buffer.from('null', 'utf8'), 'k', undefined)).toThrow(
      /the message body must be an object/,
    )
  })
})

describe('the pump settles by exhaustion, never by waiting', () => {
  it('stops when nothing moved, and reports what it did', async () => {
    const relay = new OutboxRelay(
      database,
      broker.publisher(),
      CountingClock.from('2026-03-01T09:00:00.000Z'),
    )
    const handled: string[] = []
    const consumer = new QueueConsumer(broker, QUEUE, 'spec', async (message) => {
      handled.push(message.messageId)
    })
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00030'))
    })
    const report = await new MessagingPump(relay, [consumer]).run()
    expect(report.published).toEqual(['EVT-TEST-00030'])
    expect(report.handled).toEqual(['EVT-TEST-00030'])
    expect(report.failed).toEqual([])
    expect(handled).toEqual(['EVT-TEST-00030'])
    // Uma rodada a mais que o necessário é sempre a última: a que não moveu
    // nada é o que encerra o laço.
    expect(report.rounds).toBeGreaterThanOrEqual(2)
  })

  it('CONSTRUCTED FAILURE: a handler that republishes what drives it never settles', async () => {
    // Sem teto, um ciclo seria um processo travado em vez de um erro. Aqui o
    // handler grava no outbox o mesmo evento que o acordou.
    const relay = new OutboxRelay(
      database,
      broker.publisher(),
      CountingClock.from('2026-03-01T09:00:00.000Z'),
    )
    let serial = 100
    const consumer = new QueueConsumer(broker, QUEUE, 'spec', async () => {
      serial += 1
      await database.transaction().execute(async (transaction) => {
        await appendToOutbox(transaction, record(`EVT-LOOP-00${serial}`))
      })
    })
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-LOOP-00100'))
    })
    await expect(new MessagingPump(relay, [consumer], 3).run()).rejects.toBeInstanceOf(
      PumpDidNotSettle,
    )
    await broker.purge(QUEUE)
  })

  it('reports a refused message instead of confirming it', async () => {
    const relay = new OutboxRelay(
      database,
      broker.publisher(),
      CountingClock.from('2026-03-01T09:00:00.000Z'),
    )
    const consumer = new QueueConsumer(broker, QUEUE, 'spec', () => {
      throw new Error('the handler refused')
    })
    await database.transaction().execute(async (transaction) => {
      await appendToOutbox(transaction, record('EVT-TEST-00040'))
    })
    await relay.drain()
    const report = await consumer.drain()
    expect(report.handled).toEqual([])
    expect(report.failed.map((failure) => failure.messageId)).toEqual(['EVT-TEST-00040'])
    // Recusada com requeue: ela continua na fila, que é onde a DLQ da Fase 2
    // vai entrar.
    expect(await broker.depth(QUEUE)).toBe(1)
    await broker.purge(QUEUE)
  })
})

describe('the outbox table is the same in both schemas', () => {
  it('has the columns the messaging package writes, under the ehr role', async () => {
    // `search_path` resolve `outbox` para `ehr.outbox` aqui. O teste que
    // compara os DOIS schemas coluna a coluna está em
    // `packages/persistence/src/messaging-schema.spec.ts`.
    const columns = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'ehr' AND table_name = 'outbox'
       ORDER BY column_name
    `.execute(database)
    expect(columns.rows.map((row) => row.column_name)).toEqual([
      'correlation_id',
      'event_id',
      'event_type',
      'occurred_at',
      'payload',
      'payload_version',
      'published_at',
      'sequence',
    ])
  })
})
