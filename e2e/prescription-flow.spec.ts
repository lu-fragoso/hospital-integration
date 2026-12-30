// O CAMINHO FELIZ PONTA A PONTA, com os dois serviços em PROCESSOS SEPARADOS.
//
// Este arquivo não importa `@hospital/ehr` nem `@hospital/pharmacy`. Ele sobe
// os dois como processos filhos e fala com eles por HTTP, exatamente como o
// `docker compose` os roda. A diferença não é estética:
//
//   * dois serviços dentro do MESMO processo compartilhariam transação, e o
//     rollback do banco faria o trabalho que a compensação da Fase 2 deveria
//     fazer — é a quinta armadilha do plano, "a saga que não distribui nada";
//   * e a regra de dependência do `dependency-cruiser` proíbe um serviço de
//     importar o outro. Um teste que importasse os dois seria a primeira
//     exceção a essa regra, e exceções em teste são por onde a regra deixa de
//     valer.
//
// NENHUM `sleep`. O que move as mensagens é `POST /internal/messaging/pump`,
// chamado explicitamente, e o laço para quando os dois serviços dizem que não
// têm mais o que fazer.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  connectAs,
  localEnvironment,
  resetToSeed,
  INSUFFICIENT_STOCK_DEMAND,
  INSUFFICIENT_STOCK_MEDICATION,
  INSUFFICIENT_STOCK_ON_HAND,
} from '@hospital/persistence'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import {
  BENCHMARK_TOPOLOGY_PREFIX,
  startServices,
  type StartedServices,
} from '../benchmark/patient-history/services.ts'

const environment = localEnvironment()

/**
 * As DUAS filas que os processos filhos declaram — uma por serviço.
 *
 * Era uma só na Fase 1, no Prontuário, e por ela passava a sequência inteira.
 * A Fase 2 tirou a sequência de dentro do serviço: cada um passou a ter a fila
 * das reações DELE.
 *
 * Os nomes são montados aqui a partir do prefixo em vez de importados dos
 * serviços: este arquivo não importa serviço nenhum, de propósito. Se um nome
 * base mudar, a raiz de composição e esta linha discordam, e a drenagem abaixo
 * fica vermelha — que é o lugar certo para descobrir.
 */
const QUEUES = [
  `${BENCHMARK_TOPOLOGY_PREFIX}ehr.saga-reactions`,
  `${BENCHMARK_TOPOLOGY_PREFIX}pharmacy.saga-reactions`,
]

let services: StartedServices
let broker: BrokerSession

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

interface PumpBody {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly deadLettered: readonly string[]
}

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  return { status: response.status, body: text.length === 0 ? null : (JSON.parse(text) as unknown) }
}

async function pump(baseUrl: string): Promise<PumpBody> {
  const result = await call('POST', `${baseUrl}/internal/messaging/pump`)
  expect(result.status).toBe(200)
  return result.body as PumpBody
}

/** Bombeia os dois até nenhum ter trabalho. Termina por exaustão, nunca por espera. */
async function settle(): Promise<{
  drives: number
  published: string[]
  handled: string[]
  failed: { messageId: string; reason: string }[]
}> {
  const published: string[] = []
  const handled: string[] = []
  const failed: { messageId: string; reason: string }[] = []
  for (let drive = 1; drive <= 16; drive += 1) {
    const ehr = await pump(services.ehr.baseUrl)
    const pharmacy = await pump(services.pharmacy.baseUrl)
    published.push(...ehr.published, ...pharmacy.published)
    handled.push(...ehr.handled, ...pharmacy.handled)
    failed.push(...ehr.failed, ...pharmacy.failed)
    const moved =
      ehr.published.length +
      ehr.handled.length +
      ehr.failed.length +
      pharmacy.published.length +
      pharmacy.handled.length +
      pharmacy.failed.length
    if (moved === 0) return { drives: drive, published, handled, failed }
  }
  throw new Error('the two services never settled')
}

beforeAll(async () => {
  services = await startServices()
  broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), BENCHMARK_TOPOLOGY_PREFIX)
})

afterAll(async () => {
  await services.stopAll()
  for (const queue of QUEUES) await broker.purge(queue)
  await broker.close()
  await resetToSeed(environment)
})

beforeEach(async () => {
  for (const queue of QUEUES) await broker.purge(queue)
  await resetToSeed(environment)
})

describe('a prescription crossing two processes', () => {
  it('answers PENDING, and only becomes fulfilled after the messages move', async () => {
    const created = await call('POST', `${services.ehr.baseUrl}/prescriptions`, PRESCRIPTION)
    expect(created.status).toBe(201)
    expect(created.body).toEqual({
      prescriptionId: 'PRE-00003',
      sagaId: 'SAGA-00003',
      status: 'pending',
      eventId: 'EVT-EHR-00001',
    })

    // A ASSERÇÃO QUE IMPORTA ANTES DO PUMP: nada aconteceu ainda. Sem ela,
    // este teste passaria igualmente se o caminho inteiro rodasse dentro da
    // requisição HTTP — e aí não haveria outbox nenhum sendo exercitado.
    const beforePump = await call('GET', `${services.ehr.baseUrl}/prescriptions/PRE-00003`)
    expect((beforePump.body as { status: string }).status).toBe('pending')
    const noDispensation = await call(
      'GET',
      `${services.pharmacy.baseUrl}/dispensations?prescriptionIds=PRE-00003`,
    )
    expect(noDispensation.body).toEqual({ dispensations: [] })

    const trace = await settle()
    // OS QUATRO EVENTOS, e agora os TRÊS PRIMEIROS SÃO CONSUMIDOS: a Farmácia
    // reage a `prescription.created` e ao próprio `stock.reserved`, e o
    // Prontuário reage a `dispensation.confirmed`. Na Fase 1 era o Prontuário
    // que consumia o próprio evento e emitia os dois comandos da Farmácia em
    // sequência — a ordem morava dentro dele.
    expect(trace.published).toEqual([
      'EVT-EHR-00001',
      'EVT-PHA-00001',
      'EVT-PHA-00002',
      'EVT-EHR-00002',
    ])
    expect(trace.handled).toEqual(['EVT-EHR-00001', 'EVT-PHA-00001', 'EVT-PHA-00002'])

    const afterPump = await call('GET', `${services.ehr.baseUrl}/prescriptions/PRE-00003`)
    expect(afterPump.body).toMatchObject({
      prescriptionId: 'PRE-00003',
      status: 'fulfilled',
      dispensationId: 'DSP-00001',
    })
  })

  it('takes the units off the pharmacy shelf exactly once', async () => {
    await call('POST', `${services.ehr.baseUrl}/prescriptions`, PRESCRIPTION)
    await settle()
    const stock = await call('GET', `${services.pharmacy.baseUrl}/stock?medicationIds=MED-00001`)
    expect(stock.body).toEqual({
      items: [
        {
          medicationId: 'MED-00001',
          label: 'Medicamento Sintetico A',
          quantity: 38,
          reserved: 0,
          available: 38,
        },
      ],
    })
  })

  it('does nothing more when the pump is driven again', async () => {
    // Idempotência vista de fora: bombear de novo não reprocessa nada, não
    // publica nada e não mexe no estoque.
    await call('POST', `${services.ehr.baseUrl}/prescriptions`, PRESCRIPTION)
    await settle()
    const again = await settle()
    expect(again.published).toEqual([])
    expect(again.handled).toEqual([])
    const stock = await call('GET', `${services.pharmacy.baseUrl}/stock?medicationIds=MED-00001`)
    expect((stock.body as { items: { quantity: number }[] }).items[0]?.quantity).toBe(38)
  })

  it('writes the two sides into two schemas that cannot see each other', async () => {
    // A prova de que isto é integração e não um monólito com duas pastas: a
    // prescrição está no schema `ehr` e a dispensação no `pharmacy`, e o role
    // de cada serviço é recusado no schema do outro.
    await call('POST', `${services.ehr.baseUrl}/prescriptions`, PRESCRIPTION)
    await settle()

    const ehr = await connectAs('ehr_app', environment)
    try {
      const own = await ehr.query<{ id: string }>(
        "SELECT id FROM ehr.prescriptions WHERE status = 'fulfilled'",
      )
      expect(own.rows.map((row) => row.id)).toEqual(['PRE-00003'])
      const denied = await ehr
        .query('SELECT id FROM pharmacy.dispensations')
        .then(() => null)
        .catch((error: unknown) => error)
      expect((denied as { code?: string }).code).toBe('42501')
    } finally {
      await ehr.end()
    }

    const pharmacy = await connectAs('pharmacy_app', environment)
    try {
      const own = await pharmacy.query<{ id: string }>('SELECT id FROM pharmacy.dispensations')
      expect(own.rows.map((row) => row.id)).toEqual(['DSP-00001'])
      const denied = await pharmacy
        .query('SELECT id FROM ehr.prescriptions')
        .then(() => null)
        .catch((error: unknown) => error)
      expect((denied as { code?: string }).code).toBe('42501')
    } finally {
      await pharmacy.end()
    }
  })

  it('refuses a prescription the domain rejects, with 422 and the rejection code', async () => {
    const refused = await call('POST', `${services.ehr.baseUrl}/prescriptions`, {
      ...PRESCRIPTION,
      patientId: 'PAT-0002',
      prescriberCrm: 'CRM/MG 100002',
      lines: [
        {
          medicationId: 'MED-00004',
          quantity: 1,
          dosage: { amount: 100, unit: 'mg', frequencyPerDay: 1, durationDays: 5 },
        },
      ],
    })
    expect(refused.status).toBe(422)
    expect(refused.body).toMatchObject({ error: { code: 'ALLERGY_CONFLICT' } })
    // E nada foi publicado: a transação caiu inteira.
    const trace = await settle()
    expect(trace.published).toEqual([])
  })

  it('refuses a malformed request with 400, not with 500', async () => {
    const bad = await call('POST', `${services.ehr.baseUrl}/prescriptions`, {
      patientId: 'PAT-0001',
      prescriberCrm: 'CRM/MG 100001',
      issuedOn: '2026-03-01',
      lines: [{ medicationId: 'MED-00001', quantity: 1 }],
    })
    expect(bad.status).toBe(400)
  })

  it('registers a patient over REST, which is the convention flow of §7.1', async () => {
    const registered = await call('POST', `${services.ehr.baseUrl}/patients`, {
      name: 'Paciente Sintetico Tres',
      healthPlanId: 'PLN-0001',
      allergies: ['ING-0002'],
    })
    expect(registered.status).toBe(201)
    expect(registered.body).toEqual({
      patientId: 'PAT-0003',
      name: 'Paciente Sintetico Tres',
      healthPlanId: 'PLN-0001',
      allergies: ['ING-0002'],
    })
  })
})

describe('what phase 1 did NOT have, and phase 2 does', () => {
  it('releases what a failed step promised, instead of leaving it held forever', async () => {
    // ESTE TESTE É A INVERSÃO DO DA FASE 1, e ele foi escrito lá para ser
    // invertido aqui. O nome de lá dizia, com estas palavras: "a reservation
    // left held stays held forever", e o que ele asseria era que NADA desfazia
    // o estado intermediário — porque não havia compensação.
    //
    // O QUE MUDOU é que agora a falha é PRODUZIDA pelo próprio domínio, em vez
    // de o estado intermediário ser montado à mão: `MED-00003` tem uma unidade
    // na prateleira e o pedido quer cinco. A Farmácia recusa, publica a
    // recusa, o Prontuário compensa, e a receita termina `unfulfilled`.
    //
    // A compensação com falha INJETADA no limite de transporte, e a do
    // mediador, estão em `packages/saga/compensation/` — este arquivo sobe só
    // os dois serviços e não liga o injetor.
    const created = await call('POST', `${services.ehr.baseUrl}/prescriptions`, {
      ...PRESCRIPTION,
      lines: [
        {
          medicationId: INSUFFICIENT_STOCK_MEDICATION,
          quantity: INSUFFICIENT_STOCK_DEMAND,
          dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
        },
      ],
    })
    expect(created.status).toBe(201)
    const sagaId = (created.body as { sagaId: string }).sagaId

    const trace = await settle()
    expect(trace.failed).toEqual([])

    const pharmacy = await connectAs('pharmacy_app', environment)
    try {
      // A reserva NUNCA chega a existir neste cenário: S2 recusa por regra e a
      // transação cai inteira. O que a compensação desfaz é S1.
      const reservations = await pharmacy.query<{ id: string }>(
        'SELECT id FROM pharmacy.reservations WHERE saga_id = $1',
        [sagaId],
      )
      expect(reservations.rows).toEqual([])
      const stock = await pharmacy.query<{ quantity: number; reserved: number }>(
        'SELECT quantity, reserved FROM pharmacy.stock_items WHERE medication_id = $1',
        [INSUFFICIENT_STOCK_MEDICATION],
      )
      // VALOR LITERAL, nunca `> 0`: o estoque é EXATAMENTE o de antes da saga.
      expect(stock.rows[0]).toEqual({ quantity: INSUFFICIENT_STOCK_ON_HAND, reserved: 0 })
    } finally {
      await pharmacy.end()
    }

    const ehr = await connectAs('ehr_app', environment)
    try {
      const prescription = await ehr.query<{ status: string }>(
        'SELECT status FROM ehr.prescriptions WHERE saga_id = $1',
        [sagaId],
      )
      expect(prescription.rows[0]?.status).toBe('unfulfilled')
      // E O PRESCRITOR FOI NOTIFICADO — que neste repositório significa uma
      // coisa só, dita com estas palavras no README: o evento
      // `prescription.unfulfilled` foi publicado. Nada aqui verifica que
      // alguém o leu.
      const published = await ehr.query<{ event_type: string }>(
        `SELECT event_type FROM ehr.outbox
          WHERE correlation_id = $1 AND event_type = 'prescription.unfulfilled'`,
        [sagaId],
      )
      expect(published.rows).toHaveLength(1)
    } finally {
      await ehr.end()
    }
  })

  it('has a saga log: there are tables that say where a flow stopped', async () => {
    // A OUTRA INVERSÃO. A Fase 1 asseria que NENHUMA tabela com `saga` no nome
    // existia nos dois schemas. Agora existem três — uma por schema —, e a
    // terceira é a do mediador, que nenhum dos dois roles de serviço alcança.
    const admin = await connectAs('admin', environment)
    try {
      const tables = await admin.query<{ table_schema: string; table_name: string }>(
        `SELECT table_schema, table_name FROM information_schema.tables
          WHERE table_schema IN ('ehr', 'pharmacy', 'saga') AND table_name LIKE '%saga%'
          ORDER BY table_schema`,
      )
      expect(tables.rows).toEqual([
        { table_schema: 'ehr', table_name: 'saga_log' },
        { table_schema: 'pharmacy', table_name: 'saga_log' },
        { table_schema: 'saga', table_name: 'saga_log' },
      ])
    } finally {
      await admin.end()
    }
  })

  it('writes the choreographed log in two fragments that no role reads together', async () => {
    await call('POST', `${services.ehr.baseUrl}/prescriptions`, PRESCRIPTION)
    await settle()

    const ehr = await connectAs('ehr_app', environment)
    try {
      const own = await ehr.query<{ step: string }>(
        `SELECT step FROM ehr.saga_log WHERE outcome = 'completed' ORDER BY sequence`,
      )
      expect(own.rows.map((row) => row.step)).toEqual([
        'CreatePrescription',
        'MarkPrescriptionFulfilled',
      ])
      // O OUTRO FRAGMENTO EXISTE E ELE NÃO O ALCANÇA. Reconstruir a saga
      // coreografada custa duas conexões, com dois roles — é esse o custo que
      // a §7.2 manda contar, e ele é o mesmo `42501` da §7.3.
      const denied = await ehr
        .query('SELECT step FROM pharmacy.saga_log')
        .then(() => null)
        .catch((error: unknown) => error)
      expect((denied as { code?: string }).code).toBe('42501')
    } finally {
      await ehr.end()
    }
  })
})
