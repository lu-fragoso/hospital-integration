// O COMANDO gRPC ATRAVESSANDO O FIO DE VERDADE — e o campo que a Fase 1
// acrescentou ao contrato para que a deduplicação fosse OBSERVÁVEL.
//
// POR QUE ESTE ARQUIVO MORA EM `e2e/`. Ele importa os DOIS serviços, e a regra
// `services-do-not-import-each-other` proíbe que um importe o outro. A
// proibição é sobre os serviços; um arranjo de teste que os exercita de fora
// não é um serviço, e é o único lugar do repositório de onde o cliente de um e
// o servidor do outro podem ser montados na mesma execução.
//
// POR QUE ELE EXISTE. `apps/pharmacy/src/fulfilment.spec.ts` já prova a
// idempotência CHAMANDO A FUNÇÃO. O que ele não consegue provar é que a
// informação ATRAVESSA O CONTRATO: antes de `already_applied` existir, o
// identificador devolvido era idêntico nos dois casos e um reenvio era
// indistinguível de uma primeira chamada do lado de quem chama.
//
// E ele é a demonstração do primeiro ganho que a §7.7 atribui ao monorepo:
// acrescentar o campo quebrou o build em `apps/pharmacy/src/grpc-server.ts` —
// com `TS2741: Property 'already_applied' is missing` — até que os dois lados
// fossem mudados no MESMO commit.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { localEnvironment, resetToSeed } from '@hospital/persistence'
import { CountingClock, SequenceIdFactory } from '@hospital/messaging'
import {
  createPharmacyGrpcServer,
  startGrpcServer,
  stopGrpcServer,
  openPharmacyDatabase,
  type FulfilmentDependencies,
} from '@hospital/pharmacy'
import {
  createPharmacyClient,
  PharmacyCommandFailed,
  type PharmacyCommandClient,
} from '@hospital/orchestrator'
import { FaultPlan } from '@hospital/saga'
import type { Server } from '@grpc/grpc-js'

const environment = localEnvironment()

/** Porta própria, fora das do plano e das do benchmark, para não colidir com nada. */
const PORT = 4931

let connection: ReturnType<typeof openPharmacyDatabase>
let server: Server
let client: PharmacyCommandClient

const COMMAND = {
  sagaId: 'SAGA-00077',
  prescriptionId: 'PRE-00001',
  items: [{ medicationId: 'MED-00001', quantity: 4 }],
}

beforeAll(async () => {
  connection = openPharmacyDatabase(environment)
  const dependencies: FulfilmentDependencies = {
    database: connection.database,
    clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
    reservationIds: new SequenceIdFactory('reservation_number', 'RSV-', 5),
    dispensationIds: new SequenceIdFactory('dispensation_number', 'DSP-', 5),
    eventIds: new SequenceIdFactory('event_number', 'EVT-PHA-', 5),
  }
  // O PLANO VAZIO E DESLIGADO. Este arquivo exercita o contrato gRPC, não a
  // injeção: um plano desligado garante que o interceptor está no caminho e
  // que ele não faz nada quando ninguém pediu. A injeção de verdade é
  // exercitada em `packages/saga/compensation/`.
  server = createPharmacyGrpcServer(dependencies, new FaultPlan(false))
  await startGrpcServer(server, PORT, '127.0.0.1')
  client = createPharmacyClient(`127.0.0.1:${PORT}`)
})

afterAll(async () => {
  client.close()
  await stopGrpcServer(server)
  await connection.database.destroy()
  await resetToSeed(environment)
})

beforeEach(async () => {
  await resetToSeed(environment)
})

describe('a command sent twice over the wire', () => {
  it('answers the same identifier, and says the second time that nothing changed', async () => {
    const first = await client.reserveStock(COMMAND)
    const second = await client.reserveStock(COMMAND)
    expect(first).toEqual({ reservationId: 'RSV-00001', alreadyApplied: false })
    expect(second).toEqual({ reservationId: 'RSV-00001', alreadyApplied: true })
  })

  it('held the units once, which is what idempotence means here', async () => {
    await client.reserveStock(COMMAND)
    await client.reserveStock(COMMAND)
    const stock = await connection.database
      .selectFrom('stock_items')
      .select(['quantity', 'reserved'])
      .where('medication_id', '=', 'MED-00001')
      .executeTakeFirst()
    // Se a deduplicação não tivesse atuado, `reserved` seria 8.
    expect(stock).toEqual({ quantity: 40, reserved: 4 })
  })

  it('carries the flag through the dispensation too', async () => {
    const reserved = await client.reserveStock(COMMAND)
    const first = await client.confirmDispensation({
      sagaId: COMMAND.sagaId,
      reservationId: reserved.reservationId,
    })
    const second = await client.confirmDispensation({
      sagaId: COMMAND.sagaId,
      reservationId: reserved.reservationId,
    })
    expect(first).toEqual({ dispensationId: 'DSP-00001', alreadyApplied: false })
    expect(second).toEqual({ dispensationId: 'DSP-00001', alreadyApplied: true })
  })
})

describe('a refused command crosses the wire as a named status, not as a message', () => {
  it('maps insufficient stock to FAILED_PRECONDITION', async () => {
    // `grpc.status.FAILED_PRECONDITION` é 9. O número é pinado porque é ele
    // que um chamador consulta para decidir o que fazer — comparar mensagem
    // faria a decisão depender de redação.
    const error = await client
      .reserveStock({
        sagaId: 'SAGA-00078',
        prescriptionId: 'PRE-00001',
        items: [{ medicationId: 'MED-00001', quantity: 41 }],
      })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PharmacyCommandFailed)
    if (!(error instanceof PharmacyCommandFailed)) throw new Error('unreachable')
    expect(error.code).toBe(9)
    expect(error.step).toBe('ReserveStock')
  })

  it('maps an unknown reservation to NOT_FOUND', async () => {
    const error = await client
      .confirmDispensation({ sagaId: 'SAGA-00079', reservationId: 'RSV-99999' })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PharmacyCommandFailed)
    if (!(error instanceof PharmacyCommandFailed)) throw new Error('unreachable')
    expect(error.code).toBe(5)
  })

  it('CONTROL: a well formed command over the same client succeeds', () => {
    // Sem este controle, os dois testes acima passariam igualmente se o
    // cliente estivesse quebrado e TODA chamada falhasse.
    return expect(
      client.reserveStock({
        sagaId: 'SAGA-00080',
        prescriptionId: 'PRE-00001',
        items: [{ medicationId: 'MED-00002', quantity: 1 }],
      }),
    ).resolves.toEqual({ reservationId: 'RSV-00001', alreadyApplied: false })
  })
})
