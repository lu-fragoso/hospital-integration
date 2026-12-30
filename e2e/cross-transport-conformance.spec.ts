// A MATRIZ DE CONFORMIDADE ENTRE TRANSPORTES — e divergência é falha.
//
// ───────────────────────────────────────────────────────────────────────────
// A QUARTA FALHA DESTE PROJETO, NA VERSÃO DE SEGURANÇA.
//
// No repositório irmão ela foi barata: `limit: -5` devolvia 195 itens no gRPC
// e 400 no REST. Aqui ela seria outra coisa — "o mesmo recurso exposto por
// REST e por GraphQL, com o RBAC cobrindo um e não o outro". A §7.5 pede o
// remédio por extenso: "um teste de conformidade roda a mesma matriz contra
// TODO transporte que expõe o recurso e falha se as decisões divergirem".
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE O EXAME É O RECURSO QUE PODE SER COMPARADO.
//
// Ele é o ÚNICO exposto por mais de um transporte com a MESMA LEITURA por
// trás: `GET /patients/:id/exams`, `Query.exams(patientId)` e o `subscribe` do
// WebSocket passam todos por `LaboratoryRepository`. Dois transportes sobre o
// mesmo recurso só podem ser COMPARADOS se lerem do mesmo lugar; sem isso,
// "os dois concordam" seria dois testes diferentes ficando verdes.
//
// O gRPC é o quarto transporte e está sobre OUTRO recurso — os comandos da
// Farmácia. A matriz roda, por recurso, contra os transportes que aquele
// recurso expõe: três para o exame, um para o comando. O que ela compara nos
// dois casos é a mesma coisa: que a decisão veio da mesma função.
//
// ───────────────────────────────────────────────────────────────────────────
// A ARMADILHA QUE ESTE ARQUIVO FECHA: UM TRANSPORTE QUE NÃO É EXERCITADO.
//
// Uma matriz em que o GraphQL devolvesse erro de conexão para todo mundo
// ficaria VERDE num teste que só compara "todos negaram". Três defesas:
//
//   1. **Controle positivo por transporte.** Cada um tem de ter pelo menos um
//      `allow`. Um transporte quebrado nega tudo e o controle fica vermelho.
//   2. **Contagem de sondagens pinada.** Sete atores × três transportes = 21
//      para o exame, mais cinco para o gRPC.
//   3. **A trilha de auditoria é lida depois.** Se o gateway realmente
//      atravessou os três frontes, há linhas com `transport` igual a `rest`,
//      `graphql` e `websocket` — escritas pelo caminho de produção, não pelo
//      teste.
import * as grpc from '@grpc/grpc-js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Client as PgClient } from 'pg'
import {
  COMPOSED_EXAM_LIST_QUERY,
  loadPharmacyPackageDefinition,
  PHARMACY_SERVICE_NAME,
} from '@hospital/contracts'
import { connectAs, localEnvironment, resetToSeed, type Environment } from '@hospital/persistence'
import { jsonCall } from '@hospital/messaging'
import { readTlsMaterial, TRANSPORTS, type Transport } from '@hospital/security'
import {
  OTHER_PATIENT,
  PATIENT_HIMSELF,
  PATIENT_UNDER_CARE,
  PHARMACIST,
  PHYSICIAN_WITH_CARE,
  PHYSICIAN_WITHOUT_CARE,
  STRANGER,
  type Actor,
} from '@hospital/security/testing'
import { subscribeToPatient } from '@hospital/laboratory'
import {
  GATEWAY_SUITE_TLS_DIRECTORY,
  startPlatform,
  type StartedPlatform,
} from '@hospital/gateway/testing'

const environment: Environment = localEnvironment()

/** O veredito, na forma em que os quatro transportes podem ser comparados. */
type Verdict = 'allow' | 'deny' | 'unauthenticated'

let platform: StartedPlatform
let certificateAuthority: string
let audit: PgClient
/**
 * A MARCA D'ÁGUA DA TRILHA.
 *
 * A trilha é append-only e compartilhada: o `gateway.spec.ts` deixou linhas
 * nela, e as deixará de novo na próxima execução. Toda consulta deste arquivo
 * é feita SOBRE AS LINHAS DESTA EXECUÇÃO, acima desta marca. Sem ela, "a
 * mesma decisão nos três transportes" compararia linhas de execuções
 * diferentes — e passaria ou falharia por motivo nenhum.
 */
let auditBaseline = '0'

beforeAll(async () => {
  await resetToSeed(environment)
  platform = await startPlatform(environment)
  const material = readTlsMaterial(
    { ...environment, HOSPITAL_TLS_DIR: GATEWAY_SUITE_TLS_DIRECTORY },
    'gateway',
  )
  if (material === null) throw new Error('the harness did not generate TLS material')
  certificateAuthority = material.ca
  audit = await connectAs('gateway_app', environment)
  const high = await audit.query<{ id: string }>(
    'SELECT coalesce(max(id), 0) AS id FROM audit.access_log',
  )
  auditBaseline = high.rows[0]?.id ?? '0'
})

afterAll(async () => {
  await audit?.end()
  await platform?.stopAll()
})

function authorization(actor: Actor | null): Readonly<Record<string, string>> {
  return actor === null ? {} : { authorization: `Bearer ${platform.tokenFor(actor)}` }
}

// ───────────────────────────────────────────────────────────────────────────
// AS QUATRO SONDAGENS. Cada uma traduz a resposta do SEU transporte para o
// mesmo vocabulário de três palavras — e essa tradução é o único lugar em que
// os transportes diferem neste arquivo.

async function probeRest(actor: Actor | null): Promise<Verdict> {
  const outcome = await jsonCall(
    `${platform.gateway.baseUrl}/patients/${PATIENT_UNDER_CARE}/exams`,
    { ca: certificateAuthority, headers: authorization(actor) },
  )
  if (outcome.status === 200) return 'allow'
  if (outcome.status === 403) return 'deny'
  if (outcome.status === 401) return 'unauthenticated'
  throw new Error(`REST answered ${outcome.status}, which is neither of the three verdicts`)
}

async function probeGraphQL(actor: Actor | null): Promise<Verdict> {
  const outcome = await jsonCall(`${platform.gateway.baseUrl}/graphql`, {
    method: 'POST',
    ca: certificateAuthority,
    headers: authorization(actor),
    body: JSON.stringify({
      query: COMPOSED_EXAM_LIST_QUERY,
      variables: { patientId: PATIENT_UNDER_CARE },
    }),
  })
  if (outcome.status === 403) return 'deny'
  if (outcome.status === 401) return 'unauthenticated'
  if (outcome.status !== 200) {
    throw new Error(`GraphQL answered ${outcome.status}: ${JSON.stringify(outcome.body)}`)
  }
  // A ARMADILHA DO 200 QUE NÃO É SUCESSO, de novo e aqui ela importa: um
  // corpo com `errors` seria um erro do Laboratório, não uma permissão — e
  // confundir os dois faria a matriz publicar um `allow` sobre um caminho de
  // erro, que é exatamente o que o repositório irmão fez uma vez.
  const body = outcome.body as { data?: { exams?: unknown }; errors?: readonly unknown[] }
  if (body.errors !== undefined && body.errors.length > 0) {
    throw new Error(`GraphQL answered 200 with errors: ${JSON.stringify(body.errors)}`)
  }
  if (body.data?.exams === undefined) {
    throw new Error('GraphQL answered 200 with neither data nor errors')
  }
  return 'allow'
}

async function probeWebSocket(actor: Actor | null): Promise<Verdict> {
  try {
    const socket = await subscribeToPatient(
      platform.gateway.notificationUrl,
      PATIENT_UNDER_CARE,
      {
        ca: certificateAuthority,
        ...authorization(actor),
        waitMilliseconds: 10_000,
      },
    )
    await socket.close()
    return 'allow'
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // O `upgrade` recusado é um 401 HTTP antes do handshake: o `ws` o reporta
    // como "Unexpected server response: 401".
    if (message.includes('401')) return 'unauthenticated'
    if (message.includes('forbidden')) return 'deny'
    throw error
  }
}

interface RawPharmacyClient extends grpc.Client {
  [method: string]: unknown
}

function grpcClient(): RawPharmacyClient {
  const definition = loadPharmacyPackageDefinition()
  const service = definition[PHARMACY_SERVICE_NAME]
  if (service === undefined) throw new Error(`${PHARMACY_SERVICE_NAME} is not in pharmacy.proto`)
  const Constructor = grpc.makeClientConstructor(
    service as grpc.ServiceDefinition,
    'PharmacyCommandService',
  )
  return new Constructor(
    `127.0.0.1:${platform.gateway.grpcPort}`,
    grpc.credentials.createSsl(Buffer.from(certificateAuthority, 'utf8')),
  ) as RawPharmacyClient
}

let reservations = 0

async function probeGrpc(actor: Actor | null): Promise<Verdict> {
  const client = grpcClient()
  const metadata = new grpc.Metadata()
  if (actor !== null) metadata.set('authorization', `Bearer ${platform.tokenFor(actor)}`)
  reservations += 1
  const request = {
    saga_id: `SAGA-CONFORMANCE-${String(reservations).padStart(3, '0')}`,
    prescription_id: 'PRE-00001',
    items: [{ medication_id: 'MED-00001', quantity: 1 }],
  }
  try {
    return await new Promise<Verdict>((resolve, reject) => {
      const call = client['ReserveStock'] as (
        payload: unknown,
        options: grpc.Metadata,
        done: (error: grpc.ServiceError | null, value?: unknown) => void,
      ) => void
      call.call(client, request, metadata, (error) => {
        if (error === null) {
          resolve('allow')
          return
        }
        if (error.code === grpc.status.PERMISSION_DENIED) {
          resolve('deny')
          return
        }
        if (error.code === grpc.status.UNAUTHENTICATED) {
          resolve('unauthenticated')
          return
        }
        reject(new Error(`gRPC answered ${grpc.status[error.code]}: ${error.details}`))
      })
    })
  } finally {
    client.close()
  }
}

// ───────────────────────────────────────────────────────────────────────────
// A MATRIZ, por ator, e o veredito esperado em CADA transporte.

interface Row {
  readonly actor: Actor | null
  readonly describedAs: string
  /** O veredito sobre o recurso `exam`, o mesmo nos três transportes que o expõem. */
  readonly exam: Verdict
  /** O veredito sobre `pharmacy_command`, no único transporte que o expõe. */
  readonly pharmacyCommand: Verdict
}

const MATRIX: readonly Row[] = [
  {
    actor: PHYSICIAN_WITH_CARE,
    describedAs: PHYSICIAN_WITH_CARE.describedAs,
    exam: 'allow',
    pharmacyCommand: 'deny',
  },
  {
    // A LINHA QUE A §7.5 CHAMA DE "A QUE TODO MUNDO ESQUECE". Médico de
    // verdade, token de verdade, papel de verdade — e o paciente não é dele.
    actor: PHYSICIAN_WITHOUT_CARE,
    describedAs: PHYSICIAN_WITHOUT_CARE.describedAs,
    exam: 'deny',
    pharmacyCommand: 'deny',
  },
  {
    actor: PHARMACIST,
    describedAs: PHARMACIST.describedAs,
    exam: 'deny',
    pharmacyCommand: 'allow',
  },
  {
    actor: PATIENT_HIMSELF,
    describedAs: PATIENT_HIMSELF.describedAs,
    exam: 'allow',
    pharmacyCommand: 'deny',
  },
  {
    actor: OTHER_PATIENT,
    describedAs: OTHER_PATIENT.describedAs,
    exam: 'deny',
    pharmacyCommand: 'deny',
  },
  {
    actor: STRANGER,
    describedAs: STRANGER.describedAs,
    exam: 'deny',
    pharmacyCommand: 'deny',
  },
  {
    actor: null,
    describedAs: 'nobody, with no token at all',
    exam: 'unauthenticated',
    pharmacyCommand: 'unauthenticated',
  },
]

const EXAM_TRANSPORTS: readonly { readonly name: Transport; readonly probe: (actor: Actor | null) => Promise<Verdict> }[] = [
  { name: 'rest', probe: probeRest },
  { name: 'graphql', probe: probeGraphQL },
  { name: 'websocket', probe: probeWebSocket },
]

const verdicts = new Map<string, Verdict>()
const probesByTransport = new Map<Transport, number>()

function record(transport: Transport, actor: string, verdict: Verdict): void {
  verdicts.set(`${transport}:${actor}`, verdict)
  probesByTransport.set(transport, (probesByTransport.get(transport) ?? 0) + 1)
}

describe('the same authorization matrix, against every transport that exposes the exam', () => {
  for (const row of MATRIX) {
    for (const transport of EXAM_TRANSPORTS) {
      it(`${transport.name}: ${row.describedAs} -> ${row.exam}`, async () => {
        const verdict = await transport.probe(row.actor)
        record(transport.name, row.actor?.subject ?? 'anonymous', verdict)
        expect(verdict).toBe(row.exam)
      })
    }
  }

  it('DIVERGENCE IS A FAILURE: the three transports said the same thing about every actor', () => {
    // Esta é a asserção que o plano pede, e ela é separada das de cima de
    // propósito: as de cima comparam cada transporte com a TABELA; esta
    // compara os transportes ENTRE SI. As duas juntas pegam dois defeitos
    // diferentes — a tabela errada, e um transporte que discorda dos outros.
    for (const row of MATRIX) {
      const actor = row.actor?.subject ?? 'anonymous'
      const seen = EXAM_TRANSPORTS.map((transport) => verdicts.get(`${transport.name}:${actor}`))
      expect(seen.every((verdict) => verdict !== undefined), `${actor} was not probed everywhere`).toBe(
        true,
      )
      expect(new Set(seen).size, `${actor}: ${seen.join(' / ')}`).toBe(1)
    }
  })

  it('EVERY TRANSPORT WAS EXERCISED: seven probes each, and at least one allow', () => {
    // A terceira armadilha deste arquivo. Um transporte que devolvesse erro
    // para todo mundo ficaria verde num teste que só compara negações.
    for (const transport of EXAM_TRANSPORTS) {
      expect(probesByTransport.get(transport.name), transport.name).toBe(MATRIX.length)
      const allowed = MATRIX.filter(
        (row) => verdicts.get(`${transport.name}:${row.actor?.subject ?? 'anonymous'}`) === 'allow',
      )
      expect(allowed.length, `${transport.name} allowed nobody`).toBeGreaterThan(0)
    }
  })

  it('and the audit trail proves the gateway really went through all three fronts', async () => {
    // A prova que não vem do teste: as linhas foram escritas pelo CAMINHO DE
    // PRODUÇÃO, dentro do gateway, antes de cada resposta.
    const result = await audit.query<{ transport: string; rows: string }>(
      `SELECT transport, count(*)::text AS rows FROM audit.access_log
         WHERE resource = 'exam' AND id > $1 GROUP BY transport ORDER BY transport`,
      [auditBaseline],
    )
    const byTransport = Object.fromEntries(
      result.rows.map((row) => [row.transport, Number.parseInt(row.rows, 10)]),
    )
    expect(Object.keys(byTransport).sort()).toEqual(['graphql', 'rest', 'websocket'])
    for (const transport of EXAM_TRANSPORTS) {
      // Seis atores autenticados por transporte — o anônimo não deixa linha,
      // porque um token que não valida não nomeia ninguém.
      expect(byTransport[transport.name], transport.name).toBeGreaterThanOrEqual(6)
    }
  })

  it('and the rows differ ONLY in the transport column', async () => {
    const result = await audit.query<{
      transport: string
      resource: string
      resource_id: string
      action: string
      policy: string
      decision: string
    }>(
      `SELECT DISTINCT transport, resource, resource_id, action, policy, decision
         FROM audit.access_log
        WHERE resource = 'exam' AND subject = 'physician-with-care' AND id > $1
        ORDER BY transport`,
      [auditBaseline],
    )
    expect(result.rows).toHaveLength(3)
    const withoutTransport = result.rows.map(({ transport, ...rest }) => {
      expect(TRANSPORTS).toContain(transport as Transport)
      return rest
    })
    // Três linhas, três transportes, UMA decisão. É a conformidade escrita na
    // trilha e não só no teste.
    expect(new Set(withoutTransport.map((row) => JSON.stringify(row))).size).toBe(1)
    expect(withoutTransport[0]).toMatchObject({
      resource: 'exam',
      action: 'read',
      policy: 'physician.exam.read',
      decision: 'allow',
    })
  })
})

describe('the fourth transport, over the resource only it exposes', () => {
  for (const row of MATRIX) {
    it(`grpc: ${row.describedAs} -> ${row.pharmacyCommand}`, async () => {
      const verdict = await probeGrpc(row.actor)
      record('grpc', row.actor?.subject ?? 'anonymous', verdict)
      expect(verdict).toBe(row.pharmacyCommand)
    })
  }

  it('EVERY ACTOR WAS PROBED on gRPC too, and the pharmacist got through', () => {
    expect(probesByTransport.get('grpc')).toBe(MATRIX.length)
    expect(verdicts.get('grpc:pharmacist-on-duty')).toBe('allow')
  })

  it('wrote its own audit rows, with transport = grpc', async () => {
    const result = await audit.query<{ rows: string }>(
      `SELECT count(*)::text AS rows FROM audit.access_log
        WHERE resource = 'pharmacy_command' AND transport = 'grpc' AND id > $1`,
      [auditBaseline],
    )
    expect(Number.parseInt(result.rows[0]?.rows ?? '0', 10)).toBeGreaterThanOrEqual(6)
  })

  it('records the RPC name as the resource id, so the trail says which command', async () => {
    const result = await audit.query<{ resource_id: string }>(
      `SELECT DISTINCT resource_id FROM audit.access_log
        WHERE resource = 'pharmacy_command' AND transport = 'grpc' AND id > $1`,
      [auditBaseline],
    )
    expect(result.rows.map((row) => row.resource_id)).toEqual(['ReserveStock'])
  })
})

describe('all four transports were covered, and the count is pinned', () => {
  it('probed 28 cells: 7 actors on 3 transports for the exam, plus 7 on gRPC', () => {
    const total = [...probesByTransport.values()].reduce((sum, count) => sum + count, 0)
    expect(total).toBe(28)
    expect([...probesByTransport.keys()].sort()).toEqual(['graphql', 'grpc', 'rest', 'websocket'])
  })

  it('names the same four transports the security package declares', () => {
    expect([...TRANSPORTS].sort()).toEqual(['graphql', 'grpc', 'rest', 'websocket'])
  })
})
