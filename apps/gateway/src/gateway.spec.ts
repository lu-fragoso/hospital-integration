// O GATEWAY, CONTRA OS QUATRO SERVIÇOS DE PÉ, EM TLS.
//
// Nada aqui é dublê: quatro processos de verdade, com os seus roles de banco,
// atendendo HTTPS e gRPC com certificados assinados pela CA interna gerada na
// subida; um Postgres de verdade recebendo as linhas de auditoria; e o gateway
// no meio, validando tokens RS256 contra o JWKS do emissor local.
//
// ───────────────────────────────────────────────────────────────────────────
// O PRIMEIRO BLOCO É O MAIS IMPORTANTE, E O NOME DELE DIZ POR QUÊ.
//
// "every registered route answers something that is not 404". A armadilha que
// ele fecha: **um teste de autorização que passa porque a rota nunca foi
// registrada**. Um 403 esperado e um 404 acidental são indistinguíveis para
// `expect(status).not.toBe(200)`, e a suíte inteira ficaria verde sobre uma
// superfície que não existe. Antes de qualquer asserção de política, cada rota
// da tabela é chamada COM TOKEN AUTORIZADO e o teste falha se alguma responder
// 404.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Client } from 'pg'
import {
  connectAs,
  localEnvironment,
  resetToSeed,
  type Environment,
} from '@hospital/persistence'
import { jsonCall } from '@hospital/messaging'
import { FailingAuditTrail, readTlsMaterial } from '@hospital/security'
import {
  OTHER_PATIENT,
  PATIENT_HIMSELF,
  PHARMACIST,
  PHYSICIAN_WITH_CARE,
  PHYSICIAN_WITHOUT_CARE,
  STRANGER,
  mintToken,
  type Actor,
} from '@hospital/security/testing'
import { TEST_KEY_A } from '@hospital/security/testing'
import { CountingClock } from '@hospital/messaging'
import {
  GATEWAY_SUITE_PORTS,
  GATEWAY_SUITE_TLS_DIRECTORY,
  startExtraGateway,
  startPlatform,
  type StartedPlatform,
} from '../testing/harness.ts'
import { REST_ROUTES } from './routes.ts'

const environment: Environment = localEnvironment()

let platform: StartedPlatform
let audit: Client
let certificateAuthority: string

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
})

afterAll(async () => {
  await audit?.end()
  await platform?.stopAll()
})

interface Answer {
  readonly status: number
  readonly body: unknown
}

async function through(
  method: string,
  path: string,
  options: { readonly actor?: Actor; readonly token?: string; readonly body?: unknown } = {},
): Promise<Answer> {
  const token = options.token ?? (options.actor === undefined ? null : platform.tokenFor(options.actor))
  const outcome = await jsonCall(`${platform.gateway.baseUrl}${path}`, {
    method,
    ca: certificateAuthority,
    ...(token === null ? {} : { headers: { authorization: `Bearer ${token}` } }),
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  return { status: outcome.status, body: outcome.body }
}

interface AuditRow {
  readonly subject: string
  readonly resource: string
  readonly resource_id: string
  readonly action: string
  readonly transport: string
  readonly policy: string
  readonly decision: string
}

async function auditRowsSince(id: string): Promise<readonly AuditRow[]> {
  const result = await audit.query<AuditRow>(
    `SELECT subject, resource, resource_id, action, transport, policy, decision
       FROM audit.access_log WHERE id > $1 ORDER BY id`,
    [id],
  )
  return result.rows
}

async function lastAuditId(): Promise<string> {
  const result = await audit.query<{ id: string }>(
    'SELECT coalesce(max(id), 0) AS id FROM audit.access_log',
  )
  return result.rows[0]?.id ?? '0'
}

/** Um corpo de exame válido, para as rotas de escrita. */
function examBody(patientId: string): Record<string, unknown> {
  return { patientId, panelCode: 'PNL-0002', requestedOn: '2026-04-01' }
}

describe('every registered route answers something that is not 404', () => {
  // Ver o cabeçalho deste arquivo: este bloco existe para que uma rota que não
  // foi registrada não passe por uma negação.
  const samples: Readonly<Record<string, { path: string; body?: unknown; actor: Actor }>> = {
    'GET /health': { path: '/health', actor: PHYSICIAN_WITH_CARE },
    'GET /patients/:patientId': { path: '/patients/PAT-0001', actor: PHYSICIAN_WITH_CARE },
    'GET /patients/:patientId/prescriptions': {
      path: '/patients/PAT-0001/prescriptions',
      actor: PHYSICIAN_WITH_CARE,
    },
    'GET /patients/:patientId/exams': {
      path: '/patients/PAT-0001/exams',
      actor: PHYSICIAN_WITH_CARE,
    },
    'GET /exams/:examId': { path: '/exams/EXM-00001', actor: PHYSICIAN_WITH_CARE },
    // A ROTA DO MODELO DE LEITURA, da Fase 4. Ela é a décima primeira, e a
    // única que alcança um processo que não é serviço de negócio nenhum.
    'GET /patients/:patientId/history': {
      path: '/patients/PAT-0001/history',
      actor: PHYSICIAN_WITH_CARE,
    },
    'GET /prescriptions/:prescriptionId': {
      path: '/prescriptions/PRE-00001',
      actor: PHYSICIAN_WITH_CARE,
    },
    'POST /prescriptions': {
      path: '/prescriptions',
      actor: PHYSICIAN_WITH_CARE,
      body: { patientId: 'PAT-0001' },
    },
    'POST /exams': { path: '/exams', actor: PHYSICIAN_WITH_CARE, body: examBody('PAT-0001') },
    'POST /exams/:examId/report': {
      path: '/exams/EXM-00002/report',
      actor: PHYSICIAN_WITH_CARE,
      body: { conclusion: 'x', signedBy: 'CRM/MG 100001', reportedOn: '2026-04-01' },
    },
    'POST /sagas/prescriptions': {
      path: '/sagas/prescriptions',
      actor: PHYSICIAN_WITH_CARE,
      body: { patientId: 'PAT-0001' },
    },
  }

  it('has a sample for every route in the table, and only for routes in it', () => {
    expect(Object.keys(samples).sort()).toEqual(REST_ROUTES.map((route) => route.operation).sort())
  })

  let reached = 0
  for (const route of REST_ROUTES) {
    const sample = samples[route.operation]
    it(`${route.operation} is registered and reaches a handler`, async () => {
      if (sample === undefined) throw new Error(`no sample for ${route.operation}`)
      const answer = await through(route.method, sample.path, {
        actor: sample.actor,
        ...(sample.body === undefined ? {} : { body: sample.body }),
      })
      // O que importa é que NÃO É 404. O corpo pode ser um 400 do serviço (os
      // corpos acima são deliberadamente incompletos para as rotas de
      // comando) — o que não pode é o gateway dizer que a rota não existe.
      expect(answer.status, `${route.operation} answered ${answer.status}`).not.toBe(404)
      reached += 1
    })
  }

  it('reached all eleven of them', () => {
    expect(reached).toBe(11)
  })

  it('CONTROL: a path that is NOT registered answers 404', async () => {
    // Sem este controle, "não é 404" poderia significar "este gateway nunca
    // responde 404" — e o bloco inteiro deixaria de medir alguma coisa.
    const answer = await through('GET', '/patients/PAT-0001/everything', {
      actor: PHYSICIAN_WITH_CARE,
    })
    expect(answer.status).toBe(404)
  })
})

describe('health is the only surface without a token, and it reveals nothing', () => {
  it('answers 200 with no authorization header at all', async () => {
    const answer = await through('GET', '/health')
    expect(answer.status).toBe(200)
    expect(answer.body).toEqual({ service: 'gateway', status: 'up' })
  })

  it('writes NO audit row, because there is no subject to record', async () => {
    const before = await lastAuditId()
    await through('GET', '/health')
    expect(await auditRowsSince(before)).toHaveLength(0)
  })
})

describe('authentication: the token decides whether there is a subject at all', () => {
  it('refuses a request with no bearer, with 401', async () => {
    const answer = await through('GET', '/patients/PAT-0001')
    expect(answer.status).toBe(401)
  })

  it('refuses an expired token, with 401 and the reason named', async () => {
    const expired = mintToken(
      { ...PHYSICIAN_WITH_CARE, livesForSeconds: 60 },
      { signWith: TEST_KEY_A, clock: CountingClock.from('2026-04-01T08:00:00.000Z', 1) },
    )
    const answer = await through('GET', '/patients/PAT-0001', { token: expired })
    expect(answer.status).toBe(401)
    expect(answer.body).toMatchObject({ error: { reason: 'expired' } })
  })

  it('refuses a token addressed to another client, with 401', async () => {
    const elsewhere = mintToken(
      { ...PHYSICIAN_WITH_CARE, audience: 'some-other-client' },
      { signWith: TEST_KEY_A, clock: platform.clock },
    )
    const answer = await through('GET', '/patients/PAT-0001', { token: elsewhere })
    expect(answer.body).toMatchObject({ error: { reason: 'wrong_audience' } })
  })

  it('writes NO audit row for a 401: an unverified token names nobody', async () => {
    const before = await lastAuditId()
    await through('GET', '/patients/PAT-0001')
    expect(await auditRowsSince(before)).toHaveLength(0)
  })
})

describe('authorization by RESOURCE, not by route', () => {
  it('lets the physician read the record of a patient under his care', async () => {
    const answer = await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITH_CARE })
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ patientId: 'PAT-0001' })
  })

  it('REFUSES the same physician on a patient who is not his — the one everybody forgets', async () => {
    const answer = await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITHOUT_CARE })
    expect(answer.status).toBe(403)
    expect(answer.body).toMatchObject({ error: { name: 'Forbidden' } })
  })

  it('tells the refused party nothing beyond "forbidden"', async () => {
    const answer = await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITHOUT_CARE })
    expect(JSON.stringify(answer.body)).not.toContain('PAT-0001')
    expect(JSON.stringify(answer.body)).not.toContain('under_care')
  })

  it('lets the patient read his own record and refuses him on another', async () => {
    expect((await through('GET', '/patients/PAT-0001', { actor: PATIENT_HIMSELF })).status).toBe(200)
    expect((await through('GET', '/patients/PAT-0001', { actor: OTHER_PATIENT })).status).toBe(403)
  })

  it('refuses the pharmacist on any medical record, which is the §7.5 sentence', async () => {
    expect((await through('GET', '/patients/PAT-0001', { actor: PHARMACIST })).status).toBe(403)
    expect((await through('GET', '/patients/PAT-0002', { actor: PHARMACIST })).status).toBe(403)
  })

  it('lets the pharmacist read a prescription, which is the other half of it', async () => {
    const answer = await through('GET', '/patients/PAT-0001/prescriptions', { actor: PHARMACIST })
    expect(answer.status).toBe(200)
  })

  it('refuses a valid token carrying no role this platform knows', async () => {
    const answer = await through('GET', '/patients/PAT-0001', { actor: STRANGER })
    expect(answer.status).toBe(403)
  })
})

describe('the resource is located before the decision, and an unknown one is refused', () => {
  it('lets the physician read an exam of his patient, resolved by ownership', async () => {
    // `EXM-00001` é de `PAT-0001`. O gateway não sabe disso: ele PERGUNTA ao
    // Laboratório, porque `gateway_app` não enxerga `laboratory.exams`.
    const answer = await through('GET', '/exams/EXM-00001', { actor: PHYSICIAN_WITH_CARE })
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ examId: 'EXM-00001', patientId: 'PAT-0001' })
  })

  it('refuses him on an exam of another patient', async () => {
    // `EXM-00003` é de `PAT-0002`. Mesma rota, mesmo papel, mesmo token — e a
    // resposta muda porque a INSTÂNCIA é outra. É isto que "RBAC no nível do
    // recurso" significa.
    const answer = await through('GET', '/exams/EXM-00003', { actor: PHYSICIAN_WITH_CARE })
    expect(answer.status).toBe(403)
  })

  it('answers 403 — not 404 — for an exam that does not exist, so there is no oracle', async () => {
    const answer = await through('GET', '/exams/EXM-99999', { actor: PHYSICIAN_WITH_CARE })
    expect(answer.status).toBe(403)
  })

  it('records the denial with the id that was asked for, which is what makes a probe visible', async () => {
    const before = await lastAuditId()
    await through('GET', '/exams/EXM-99999', { actor: PHYSICIAN_WITH_CARE })
    const rows = await auditRowsSince(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      resource: 'exam',
      resource_id: 'EXM-99999',
      decision: 'deny',
    })
  })
})

describe('the read audit trail: one row per access, with the subject and the decision', () => {
  it('writes exactly ONE row for a GET of a patient record', async () => {
    const before = await lastAuditId()
    await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITH_CARE })
    const rows = await auditRowsSince(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({
      subject: 'physician-with-care',
      resource: 'patient_record',
      resource_id: 'PAT-0001',
      action: 'read',
      transport: 'rest',
      policy: 'physician.patient_record.read',
      decision: 'allow',
    })
  })

  it('writes a row for the DENIAL too, naming the policy that refused', async () => {
    const before = await lastAuditId()
    await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITHOUT_CARE })
    const rows = await auditRowsSince(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      subject: 'physician-without-care',
      resource: 'patient_record',
      resource_id: 'PAT-0001',
      decision: 'deny',
      policy: 'deny:patient_record.read',
    })
  })

  it('never writes the token, in any column', async () => {
    const token = platform.tokenFor(PHYSICIAN_WITH_CARE)
    const before = await lastAuditId()
    await through('GET', '/patients/PAT-0001', { token })
    const rows = await auditRowsSince(before)
    expect(JSON.stringify(rows)).not.toContain(token.slice(0, 32))
  })

  it('CONTROL: a second request writes a second row, so the count means something', async () => {
    const before = await lastAuditId()
    await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITH_CARE })
    await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITH_CARE })
    expect(await auditRowsSince(before)).toHaveLength(2)
  })
})

describe('the audit trail is fail-closed, and the request does not reach the service', () => {
  it('answers 503 and creates NOTHING when the trail refuses the write', async () => {
    // A contagem ANTES, pela porta que funciona. Ela não é 2: o bloco de
    // registro de rotas já pediu um exame novo para `PAT-0001`. Pinar o
    // literal aqui seria pinar um efeito colateral de outro teste, e é assim
    // que uma suíte passa a depender da ordem dela.
    const before = await through('GET', '/patients/PAT-0001/exams', { actor: PHYSICIAN_WITH_CARE })
    const examsBeforeTheAttempt = (before.body as { exams: unknown[] }).exams.length
    // UM SEGUNDO GATEWAY, duas portas ao lado, na frente dos MESMOS quatro
    // serviços — com a trilha que sempre falha. Uma plataforma inteira nova
    // disputaria as portas dos processos filhos; e simular a falha provaria
    // que o `catch` existe, não que o dado não foi tocado.
    const failing = await startExtraGateway(environment, {
      audit: new FailingAuditTrail(),
      // +100: 4900/4901. Um deslocamento pequeno cairia em cima das portas
      // dos próprios serviços (o Prontuário está na 4810).
      gatewayPortOffset: 100,
    })
    try {
      const examsBefore = await jsonCall(
        `${failing.gateway.baseUrl}/patients/PAT-0001/exams`,
        {
          ca: certificateAuthority,
          headers: { authorization: `Bearer ${failing.tokenFor(PHYSICIAN_WITH_CARE)}` },
        },
      )
      expect(examsBefore.status).toBe(503)
      expect(examsBefore.body).toMatchObject({ error: { name: 'AuditWriteFailed' } })

      const created = await jsonCall(`${failing.gateway.baseUrl}/exams`, {
        method: 'POST',
        ca: certificateAuthority,
        headers: { authorization: `Bearer ${failing.tokenFor(PHYSICIAN_WITH_CARE)}` },
        body: JSON.stringify(examBody('PAT-0001')),
      })
      expect(created.status).toBe(503)

      // A ASSERÇÃO QUE IMPORTA: o Laboratório NÃO recebeu o comando. Sem ela,
      // "fail-closed" significaria "respondeu 503 depois de escrever", que é
      // fail-open com um código de status bonito.
      const list = await jsonCall(`${failing.gateway.baseUrl}/patients/PAT-0001/exams`, {
        ca: certificateAuthority,
        headers: { authorization: `Bearer ${failing.tokenFor(PHYSICIAN_WITH_CARE)}` },
      })
      expect(list.status).toBe(503)
    } finally {
      await failing.stop()
    }
    // E a conferência pela porta que FUNCIONA: a lista não mudou. É esta
    // asserção que distingue "fail-closed" de "respondeu 503 depois de
    // escrever" — que é fail-open com um código de status bonito.
    const after = await through('GET', '/patients/PAT-0001/exams', { actor: PHYSICIAN_WITH_CARE })
    expect(after.status).toBe(200)
    expect((after.body as { exams: unknown[] }).exams).toHaveLength(examsBeforeTheAttempt)
  })
})

describe('TLS is on, at the edge and to the services', () => {
  it('serves the edge over HTTPS, and the certificate is the internal one', () => {
    expect(platform.gateway.baseUrl.startsWith('https://')).toBe(true)
    expect(platform.gateway.tls).not.toBeNull()
  })

  it('reaches every service over https or over grpc with the internal CA', () => {
    const endpoints = platform.gateway.upstreams.endpoints
    expect(endpoints.ehr.rest.startsWith('https://')).toBe(true)
    expect(endpoints.pharmacy.rest.startsWith('https://')).toBe(true)
    expect(endpoints.laboratory.graphql?.startsWith('https://')).toBe(true)
    expect(endpoints.laboratory.websocket?.startsWith('wss://')).toBe(true)
    expect(platform.gateway.upstreams.certificateAuthority).toContain('BEGIN CERTIFICATE')
  })

  it('refuses a plaintext request to the TLS edge', async () => {
    await expect(
      jsonCall(`http://127.0.0.1:${GATEWAY_SUITE_PORTS.gatewayHttp}/health`),
    ).rejects.toThrow()
  })

  it('refuses a client that does not trust the internal CA', async () => {
    // Sem a CA, o cliente não consegue validar o certificado — que é
    // exatamente o que se quer: a raiz é gerada na subida e NÃO está no
    // armazém de confiança do sistema.
    await expect(jsonCall(`${platform.gateway.baseUrl}/health`)).rejects.toThrow(
      /certificate|UNABLE_TO_VERIFY|self[- ]signed/i,
    )
  })

  it('CONTROL: the same request with the CA succeeds', async () => {
    const answer = await jsonCall(`${platform.gateway.baseUrl}/health`, {
      ca: certificateAuthority,
    })
    expect(answer.status).toBe(200)
  })

  it('refuses a plaintext request to a SERVICE port, because the services speak TLS too', async () => {
    await expect(
      jsonCall(`http://127.0.0.1:${GATEWAY_SUITE_PORTS.laboratoryHttp}/health`),
    ).rejects.toThrow()
  })
})

// ───────────────────────────────────────────────────────────────────────────
// ESTE BLOCO É O ÚLTIMO DO ARQUIVO, E A ORDEM É DELIBERADA: ele MATA o
// Laboratório para abrir o circuito, e um serviço morto estragaria qualquer
// asserção que viesse depois.
describe('the circuit breaker opens by count and short-circuits without calling', () => {
  it('opens after three failures and then refuses without reaching the service', async () => {
    const laboratory = platform.services.find((service) => service.name === 'laboratory')
    expect(laboratory).toBeDefined()
    await laboratory?.stop()

    const answers: number[] = []
    for (let attempt = 0; attempt < 3; attempt += 1) {
      answers.push((await through('GET', '/patients/PAT-0001/exams', { actor: PHYSICIAN_WITH_CARE })).status)
    }
    // 502: o serviço de baixo não respondeu. É falha DELE, e o cliente
    // precisa distinguir isso de uma recusa de política.
    expect(answers).toEqual([502, 502, 502])
    expect(platform.gateway.breakers.reports()['laboratory']?.state).toBe('open')

    const attemptedBefore = platform.gateway.breakers.reports()['laboratory']?.attempted ?? 0
    const refused = await through('GET', '/patients/PAT-0001/exams', { actor: PHYSICIAN_WITH_CARE })
    expect(refused.status).toBe(503)
    expect(refused.body).toMatchObject({ error: { name: 'CircuitOpen', service: 'laboratory' } })
    // A asserção que importa: o contador de tentativas NÃO subiu. O gateway
    // recusou sem tocar no serviço — que é o que um disjuntor faz.
    expect(platform.gateway.breakers.reports()['laboratory']?.attempted).toBe(attemptedBefore)
  })

  it('leaves the OTHER circuits closed: one outage does not cut the platform', async () => {
    const answer = await through('GET', '/patients/PAT-0001', { actor: PHYSICIAN_WITH_CARE })
    expect(answer.status).toBe(200)
    expect(platform.gateway.breakers.reports()['ehr']?.state).toBe('closed')
  })

  it('audits the allowed access even when the service behind it fails', async () => {
    // A consequência declarada da ordem dos passos: a trilha registra que o
    // acesso foi AUTORIZADO, não que ele teve sucesso. Dizer isso aqui, com
    // uma asserção, é mais honesto do que deixá-la só no comentário.
    const before = await lastAuditId()
    await through('GET', '/patients/PAT-0001/exams', { actor: PHYSICIAN_WITH_CARE })
    const rows = await auditRowsSince(before)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ resource: 'exam', decision: 'allow' })
  })
})
