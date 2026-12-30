// RESERVA E DISPENSAÇÃO contra o Postgres de verdade.
//
// O que estes testes NÃO são: evidência de saga. Não há saga nesta fase —
// nada compensa, não há log e não há injeção de falha. O caso de estoque
// insuficiente aqui é uma FALHA SIMPLES do comando, e o teste diz isso no
// nome para que ninguém o cite como compensação.
//
// Os identificadores são literais (`RSV-00001`, `DSP-00001`) porque
// `resetToSeed` rebobina as sequências antes de cada teste. Asserir o valor
// literal em vez de "algum identificador" é o que transforma um teste de
// "não lançou" num teste de "fez isto".
import { sql } from 'kysely'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { databaseFor, localEnvironment, poolAs, resetToSeed } from '@hospital/persistence'
import { CountingClock, SequenceIdFactory, readPendingOutbox } from '@hospital/messaging'
import { parseStockReserved } from '@hospital/contracts'
import type { PharmacyDatabase } from './database.ts'
import {
  confirmDispensation,
  reserveStock,
  CONFIRM_DISPENSATION_CONSUMER,
  RESERVE_STOCK_CONSUMER,
  type FulfilmentDependencies,
} from './fulfilment.ts'
import {
  InsufficientStock,
  ReservationAlreadyConsumed,
  UnknownMedication,
  UnknownReservation,
} from './errors.ts'
import { stockOf } from './queries.ts'

const environment = localEnvironment()
const pool = poolAs('pharmacy_app', environment)
const database = databaseFor<PharmacyDatabase>('pharmacy_app', pool, environment)

function dependencies(): FulfilmentDependencies {
  return {
    database,
    clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
    reservationIds: new SequenceIdFactory('reservation_number', 'RSV-', 5),
    dispensationIds: new SequenceIdFactory('dispensation_number', 'DSP-', 5),
    eventIds: new SequenceIdFactory('event_number', 'EVT-PHA-', 5),
  }
}

const COMMAND = {
  sagaId: 'SAGA-00009',
  prescriptionId: 'PRE-09001',
  items: [{ medicationId: 'MED-00001', quantity: 3 }],
} as const

beforeEach(async () => {
  await resetToSeed(environment)
})

afterAll(async () => {
  await resetToSeed(environment)
  await database.destroy()
})

async function availableOf(medicationId: string): Promise<number> {
  const [item] = await stockOf(database, [medicationId])
  if (item === undefined) throw new Error(`${medicationId} is not on the shelf`)
  return item.available
}

async function onShelf(medicationId: string): Promise<{ quantity: number; reserved: number }> {
  const [item] = await stockOf(database, [medicationId])
  if (item === undefined) throw new Error(`${medicationId} is not on the shelf`)
  return { quantity: item.quantity, reserved: item.reserved }
}

describe('reserving stock', () => {
  it('holds the units without taking them off the shelf', async () => {
    const outcome = await reserveStock(dependencies(), COMMAND)
    expect(outcome).toEqual({ reservationId: 'RSV-00001', alreadyApplied: false })
    // A distinção que o passo S2 existe para gravar: o estoque FÍSICO não
    // muda; o que muda é quanto dele já está prometido. Sem ela, reservar e
    // dispensar seriam a mesma operação e a compensação da Fase 2 não teria o
    // que desfazer.
    expect(await onShelf('MED-00001')).toEqual({ quantity: 40, reserved: 3 })
    expect(await availableOf('MED-00001')).toBe(37)
  })

  it('writes the event in the same transaction, and it parses as the contract', async () => {
    await reserveStock(dependencies(), COMMAND)
    const pending = await readPendingOutbox(database, 10)
    expect(pending.map((event) => event.eventType)).toEqual(['stock.reserved'])
    const envelope = parseStockReserved(pending[0])
    expect(envelope.payload).toEqual({
      reservationId: 'RSV-00001',
      prescriptionId: 'PRE-09001',
      lines: [{ medicationId: 'MED-00001', quantity: 3 }],
    })
    expect(envelope.correlationId).toBe('SAGA-00009')
  })

  it('is idempotent by saga id: the second call changes nothing and says so', async () => {
    // A promessa que o próprio `.proto` faz: "reenviar o mesmo comando não
    // reserva duas vezes". O que prova isso não é a ausência de erro — é o
    // estoque continuar igual e o identificador ser o MESMO.
    const first = await reserveStock(dependencies(), COMMAND)
    const second = await reserveStock(dependencies(), COMMAND)
    expect(first).toEqual({ reservationId: 'RSV-00001', alreadyApplied: false })
    expect(second).toEqual({ reservationId: 'RSV-00001', alreadyApplied: true })
    expect(await onShelf('MED-00001')).toEqual({ quantity: 40, reserved: 3 })
    const reservations = await database.selectFrom('reservations').select('id').execute()
    expect(reservations).toHaveLength(1)
  })

  it('marks the command in the inbox, which is what makes it idempotent', async () => {
    await reserveStock(dependencies(), COMMAND)
    const claimed = await sql<{ consumer: string; message_id: string }>`
      SELECT consumer, message_id FROM inbox ORDER BY consumer
    `.execute(database)
    expect(claimed.rows).toEqual([
      { consumer: RESERVE_STOCK_CONSUMER, message_id: 'SAGA-00009:ReserveStock' },
    ])
  })

  it('FAILS, leaving nothing behind, when the shelf cannot cover the request', async () => {
    // ESTE TESTE NÃO É EVIDÊNCIA DE COMPENSAÇÃO, e continua não sendo. O
    // comando falha, a transação inteira cai, e nada desfaz nada porque nada
    // chegou a ser feito — é a recusa de DOMÍNIO que a saga transforma em
    // compensação, e quem prova a compensação é
    // `packages/saga/compensation/`, contra três processos e um broker.
    // Citar este teste como evidência de saga seria a armadilha nº 1 do
    // projeto na sua forma local.
    const dependency = dependencies()
    await expect(
      reserveStock(dependency, {
        sagaId: 'SAGA-00010',
        prescriptionId: 'PRE-09002',
        items: [{ medicationId: 'MED-00001', quantity: 41 }],
      }),
    ).rejects.toBeInstanceOf(InsufficientStock)
    expect(await onShelf('MED-00001')).toEqual({ quantity: 40, reserved: 0 })
    expect(await database.selectFrom('reservations').select('id').execute()).toHaveLength(0)
    expect(await readPendingOutbox(database, 10)).toHaveLength(0)
    // E o inbox também fica limpo: a mensagem pode ser reentregue, porque o
    // efeito não aconteceu.
    const claimed = await sql<{ total: string }>`SELECT count(*)::text AS total FROM inbox`.execute(
      database,
    )
    expect(claimed.rows[0]?.total).toBe('0')
  })

  it('names the shortage with the numbers, not with an adjective', async () => {
    const error = await reserveStock(dependencies(), {
      sagaId: 'SAGA-00011',
      prescriptionId: 'PRE-09003',
      items: [{ medicationId: 'MED-00001', quantity: 41 }],
    }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(InsufficientStock)
    if (!(error instanceof InsufficientStock)) throw new Error('unreachable')
    expect(error.available).toBe(40)
    expect(error.requested).toBe(41)
    expect(error.medicationId).toBe('MED-00001')
  })

  it('CONTROL: the very same request succeeds one unit lower', async () => {
    // O outro lado da falha construída: a recusa acima tem de vir da
    // QUANTIDADE e não de o caminho estar quebrado.
    const outcome = await reserveStock(dependencies(), {
      sagaId: 'SAGA-00012',
      prescriptionId: 'PRE-09004',
      items: [{ medicationId: 'MED-00001', quantity: 40 }],
    })
    expect(outcome.reservationId).toBe('RSV-00001')
    expect(await availableOf('MED-00001')).toBe(0)
  })

  it('refuses a medication that is not on the shelf, and says it is not a shortage', async () => {
    // Zero linhas afetadas tem DUAS causas. Confundi-las esconderia um erro de
    // catálogo atrás de um erro de estoque.
    await expect(
      reserveStock(dependencies(), {
        sagaId: 'SAGA-00013',
        prescriptionId: 'PRE-09005',
        items: [{ medicationId: 'MED-99999', quantity: 1 }],
      }),
    ).rejects.toBeInstanceOf(UnknownMedication)
  })

  it('refuses a reservation with no item', async () => {
    await expect(
      reserveStock(dependencies(), { sagaId: 'S', prescriptionId: 'P', items: [] }),
    ).rejects.toThrow(/reserves nothing/)
  })
})

describe('confirming a dispensation', () => {
  it('takes the held units off the shelf and spends the reservation', async () => {
    await reserveStock(dependencies(), COMMAND)
    const outcome = await confirmDispensation(dependencies(), {
      sagaId: 'SAGA-00009',
      reservationId: 'RSV-00001',
    })
    expect(outcome).toEqual({ dispensationId: 'DSP-00001', alreadyApplied: false })
    expect(await onShelf('MED-00001')).toEqual({ quantity: 37, reserved: 0 })
    const reservation = await database
      .selectFrom('reservations')
      .select('status')
      .where('id', '=', 'RSV-00001')
      .executeTakeFirst()
    expect(reservation?.status).toBe('consumed')
  })

  it('writes dispensation.confirmed alongside stock.reserved, in order of writing', async () => {
    await reserveStock(dependencies(), COMMAND)
    await confirmDispensation(dependencies(), { sagaId: 'SAGA-00009', reservationId: 'RSV-00001' })
    const pending = await readPendingOutbox(database, 10)
    expect(pending.map((event) => event.eventType)).toEqual([
      'stock.reserved',
      'dispensation.confirmed',
    ])
    expect(pending.map((event) => event.eventId)).toEqual(['EVT-PHA-00001', 'EVT-PHA-00002'])
  })

  it('is idempotent by saga id', async () => {
    await reserveStock(dependencies(), COMMAND)
    const first = await confirmDispensation(dependencies(), {
      sagaId: 'SAGA-00009',
      reservationId: 'RSV-00001',
    })
    const second = await confirmDispensation(dependencies(), {
      sagaId: 'SAGA-00009',
      reservationId: 'RSV-00001',
    })
    expect(first).toEqual({ dispensationId: 'DSP-00001', alreadyApplied: false })
    expect(second).toEqual({ dispensationId: 'DSP-00001', alreadyApplied: true })
    // O estoque saiu UMA vez. É esta linha que distingue idempotência de
    // "não lançou duas vezes".
    expect(await onShelf('MED-00001')).toEqual({ quantity: 37, reserved: 0 })
    expect(await database.selectFrom('dispensations').select('id').execute()).toHaveLength(1)
  })

  it('marks the command under its own inbox consumer, separate from the reservation', async () => {
    await reserveStock(dependencies(), COMMAND)
    await confirmDispensation(dependencies(), { sagaId: 'SAGA-00009', reservationId: 'RSV-00001' })
    const claimed = await sql<{ consumer: string; message_id: string }>`
      SELECT consumer, message_id FROM inbox ORDER BY consumer
    `.execute(database)
    // Dois passos da MESMA correlação. Com a chave só no identificador de
    // correlação, o segundo passo acharia que já tinha rodado.
    expect(claimed.rows).toEqual([
      { consumer: CONFIRM_DISPENSATION_CONSUMER, message_id: 'SAGA-00009:ConfirmDispensation' },
      { consumer: RESERVE_STOCK_CONSUMER, message_id: 'SAGA-00009:ReserveStock' },
    ])
  })

  it('refuses a reservation that does not exist', async () => {
    await expect(
      confirmDispensation(dependencies(), { sagaId: 'SAGA-00009', reservationId: 'RSV-99999' }),
    ).rejects.toBeInstanceOf(UnknownReservation)
  })

  it('refuses to spend the same reservation through a second correlation', async () => {
    await reserveStock(dependencies(), COMMAND)
    await confirmDispensation(dependencies(), { sagaId: 'SAGA-00009', reservationId: 'RSV-00001' })
    await expect(
      confirmDispensation(dependencies(), { sagaId: 'SAGA-00014', reservationId: 'RSV-00001' }),
    ).rejects.toBeInstanceOf(ReservationAlreadyConsumed)
    expect(await onShelf('MED-00001')).toEqual({ quantity: 37, reserved: 0 })
  })

  it('refuses a command whose correlation does not match the reservation', async () => {
    // Aceitar a divergência deixaria um fluxo consumir a reserva de outro, e a
    // dispensação apareceria correlacionada ao pedido errado.
    await reserveStock(dependencies(), COMMAND)
    await expect(
      confirmDispensation(dependencies(), { sagaId: 'SAGA-00099', reservationId: 'RSV-00001' }),
    ).rejects.toThrow(/belongs to SAGA-00009/)
  })
})

describe('the database refuses to promise what is not there', () => {
  it('CONSTRUCTED FAILURE: reserving more than the shelf holds is a check violation', async () => {
    // A guarda da aplicação está na cláusula `WHERE` da atualização. Esta é a
    // rede EMBAIXO dela: mesmo que alguém escrevesse um caminho novo sem a
    // guarda, o banco recusaria. Sem este teste, `CHECK (reserved <= quantity)`
    // seria uma linha de DDL que ninguém exercita.
    await expect(
      sql`UPDATE stock_items SET reserved = quantity + 1 WHERE medication_id = 'MED-00001'`.execute(
        database,
      ),
    ).rejects.toThrow(/stock_items_reserved_within_quantity/)
  })

  it('CONTROL: reserving exactly what the shelf holds is accepted', async () => {
    await sql`UPDATE stock_items SET reserved = quantity WHERE medication_id = 'MED-00001'`.execute(
      database,
    )
    expect(await availableOf('MED-00001')).toBe(0)
  })
})
