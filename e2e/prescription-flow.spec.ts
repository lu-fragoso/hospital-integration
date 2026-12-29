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
import { connectAs, localEnvironment, resetToSeed } from '@hospital/persistence'
import { brokerUrlFromEnvironment, BrokerSession } from '@hospital/messaging'
import {
  BENCHMARK_TOPOLOGY_PREFIX,
  startServices,
  type StartedServices,
} from '../benchmark/patient-history/services.ts'

const environment = localEnvironment()

/**
 * A fila que o Prontuário filho declara.
 *
 * O nome é montado aqui a partir do prefixo em vez de importado de
 * `@hospital/ehr`: este arquivo não importa serviço nenhum, de propósito. Se
 * o nome base mudar, `apps/ehr/src/service.ts` e esta linha discordam, e o
 * teste de drenagem abaixo fica vermelho — que é o lugar certo para descobrir.
 */
const QUEUE = `${BENCHMARK_TOPOLOGY_PREFIX}ehr.prescription-flow`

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
async function settle(): Promise<{ drives: number; published: string[]; handled: string[] }> {
  const published: string[] = []
  const handled: string[] = []
  for (let drive = 1; drive <= 8; drive += 1) {
    const ehr = await pump(services.ehr.baseUrl)
    const pharmacy = await pump(services.pharmacy.baseUrl)
    expect([...ehr.failed, ...pharmacy.failed]).toEqual([])
    published.push(...ehr.published, ...pharmacy.published)
    handled.push(...ehr.handled, ...pharmacy.handled)
    if (
      ehr.published.length + ehr.handled.length + pharmacy.published.length + pharmacy.handled.length ===
      0
    ) {
      return { drives: drive, published, handled }
    }
  }
  throw new Error('the two services never settled')
}

beforeAll(async () => {
  services = await startServices()
  broker = await BrokerSession.open(brokerUrlFromEnvironment(environment), BENCHMARK_TOPOLOGY_PREFIX)
})

afterAll(async () => {
  await services.stopAll()
  await broker.purge(QUEUE)
  await broker.close()
  await resetToSeed(environment)
})

beforeEach(async () => {
  await broker.purge(QUEUE)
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
    expect(trace.published).toEqual([
      'EVT-EHR-00001',
      'EVT-PHA-00001',
      'EVT-PHA-00002',
      'EVT-EHR-00002',
    ])
    expect(trace.handled).toEqual(['EVT-EHR-00001', 'EVT-PHA-00002'])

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

describe('what this phase does NOT have', () => {
  it('has no compensation: a reservation left held stays held forever', async () => {
    // O BURACO QUE A FASE 2 FECHA, EXERCIDO em vez de descrito.
    //
    // O estado intermediário é construído à mão — estoque prometido, nenhuma
    // dispensação — porque esta fase não tem como PRODUZI-LO: não há injeção
    // de falha, e o caminho para a frente emite os dois comandos em sequência.
    // Construído o estado, o sistema inteiro é bombeado até se assentar, e a
    // asserção é que NADA o desfez.
    //
    // Note o que este teste NÃO é: não é um teste de compensação. Ele é a
    // prova de que ela não existe, que é a afirmação que esta fase faz.
    const pharmacy = await connectAs('pharmacy_app', environment)
    try {
      await pharmacy.query(
        `INSERT INTO pharmacy.reservations (id, saga_id, prescription_id, status, recorded_at)
         VALUES ('RSV-09999', 'SAGA-09999', 'PRE-00001', 'held', '2026-03-01T09:00:00.000Z')`,
      )
      await pharmacy.query(
        `INSERT INTO pharmacy.reservation_items (reservation_id, medication_id, quantity)
         VALUES ('RSV-09999', 'MED-00001', 5)`,
      )
      await pharmacy.query(
        "UPDATE pharmacy.stock_items SET reserved = reserved + 5 WHERE medication_id = 'MED-00001'",
      )

      await settle()

      const held = await pharmacy.query<{ status: string; reserved: number }>(
        `SELECT r.status, s.reserved
           FROM pharmacy.reservations r
           JOIN pharmacy.stock_items s ON s.medication_id = 'MED-00001'
          WHERE r.id = 'RSV-09999'`,
      )
      expect(held.rows[0]).toEqual({ status: 'held', reserved: 5 })
    } finally {
      await pharmacy.end()
    }
  })

  it('has no saga log: there is no table that says where a flow stopped', async () => {
    const admin = await connectAs('admin', environment)
    try {
      const tables = await admin.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema IN ('ehr', 'pharmacy') AND table_name LIKE '%saga%'`,
      )
      expect(tables.rows).toEqual([])
    } finally {
      await admin.end()
    }
  })
})
