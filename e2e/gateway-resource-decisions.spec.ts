// AS DUAS DECISÕES QUE SÓ EXISTEM FORA DO REQUISIÇÃO-RESPOSTA.
//
// Este arquivo mora em `e2e/` e não ao lado do gateway por uma razão de regra:
// ele precisa do CLIENTE do Laboratório (`subscribeToPatient`) e do documento
// GraphQL publicado, e `services-do-not-import-each-other` proíbe um serviço
// de importar outro — inclusive de um `.spec.ts`, de propósito, porque um
// import de teste resolve pelo mesmo grafo que um import de produção. `e2e/`
// não é serviço: ele é o lugar de onde o sistema é olhado de fora.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ESTÁ SOB TESTE AQUI, e os dois são buracos clássicos.
//
// **1. A variável do GraphQL não está ligada ao documento.** Nada impede um
// cliente de embutir o identificador no texto da consulta e mandar outro nas
// variáveis: o gateway autorizaria um paciente e o Laboratório serviria o
// outro. A defesa é a lista de consultas publicadas, e aqui ela é atacada com
// o documento que explora exatamente isso.
//
// **2. O WebSocket não é requisição-resposta, e decidir só no `subscribe`
// libera recursos que ainda não existiam.** Um laudo emitido depois da
// assinatura é um recurso novo; autorizá-lo pela decisão de um minuto atrás é
// confiar numa resposta que ninguém pediu. A prova é uma SEGUNDA linha de
// auditoria, cujo `resource_id` é o EXAME empurrado e não o paciente assinado.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Client as PgClient } from 'pg'
import { COMPOSED_EXAM_LIST_QUERY } from '@hospital/contracts'
import { jsonCall } from '@hospital/messaging'
import { connectAs, localEnvironment, resetToSeed, type Environment } from '@hospital/persistence'
import { readTlsMaterial } from '@hospital/security'
import {
  PATIENT_NOT_UNDER_CARE,
  PATIENT_UNDER_CARE,
  PHYSICIAN_WITHOUT_CARE,
  PHYSICIAN_WITH_CARE,
  type Actor,
} from '@hospital/security/testing'
import { subscribeToPatient } from '@hospital/laboratory'
import {
  GATEWAY_SUITE_TLS_DIRECTORY,
  startPlatform,
  type StartedPlatform,
} from '@hospital/gateway/testing'

const environment: Environment = localEnvironment()

let platform: StartedPlatform
let certificateAuthority: string
let audit: PgClient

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
  options: { readonly actor: Actor; readonly body?: unknown },
): Promise<Answer> {
  const outcome = await jsonCall(`${platform.gateway.baseUrl}${path}`, {
    method,
    ca: certificateAuthority,
    headers: { authorization: `Bearer ${platform.tokenFor(options.actor)}` },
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

/** Um corpo de exame válido, para a rota de escrita. */
function examBody(patientId: string): Record<string, unknown> {
  return { patientId, panelCode: 'PNL-0002', requestedOn: '2026-04-01' }
}

describe('the GraphQL front binds the variable to the document', () => {
  // A ARMADILHA, LITERAL. Nada obriga a variável a ter alguma coisa a ver com
  // o documento: um cliente pode embutir o identificador no texto da consulta
  // e mandar outro nas variáveis. O gateway autorizaria um paciente e o
  // Laboratório serviria o outro.
  const UNBOUND = `query Sneaky($patientId: ID!) {
  exams(patientId: "${PATIENT_NOT_UNDER_CARE}") {
    id
  }
}`

  async function graphql(
    query: string,
    variables: Readonly<Record<string, unknown>>,
    actor: Actor,
  ): Promise<Answer> {
    const outcome = await jsonCall(`${platform.gateway.baseUrl}/graphql`, {
      method: 'POST',
      ca: certificateAuthority,
      headers: { authorization: `Bearer ${platform.tokenFor(actor)}` },
      body: JSON.stringify({ query, variables }),
    })
    return { status: outcome.status, body: outcome.body }
  }

  it('REFUSES a document that is not one of the published ones', async () => {
    const answer = await graphql(UNBOUND, { patientId: PATIENT_UNDER_CARE }, PHYSICIAN_WITH_CARE)
    expect(answer.status).toBe(400)
    expect(JSON.stringify(answer.body)).toContain('QueryNotAllowed')
  })

  it('and the refusal happens BEFORE any authorisation row is written', async () => {
    // Não há recurso ainda: o documento foi recusado antes de existir uma
    // instância para auditar. Uma linha aqui seria uma linha sobre nada.
    const before = await lastAuditId()
    await graphql(UNBOUND, { patientId: PATIENT_UNDER_CARE }, PHYSICIAN_WITH_CARE)
    expect(await auditRowsSince(before)).toHaveLength(0)
  })

  it('CONTROL: the published document, with the same variable, is served', async () => {
    // Sem este controle, "recusou" poderia significar "este endpoint recusa
    // tudo", e a lista de consultas permitidas estaria protegendo nada.
    const answer = await graphql(
      COMPOSED_EXAM_LIST_QUERY,
      { patientId: PATIENT_UNDER_CARE },
      PHYSICIAN_WITH_CARE,
    )
    expect(answer.status).toBe(200)
    expect(answer.body).toMatchObject({ data: {} })
  })

  it('and the published document reaching ANOTHER patient is denied, not served', async () => {
    const answer = await graphql(
      COMPOSED_EXAM_LIST_QUERY,
      { patientId: PATIENT_NOT_UNDER_CARE },
      PHYSICIAN_WITH_CARE,
    )
    expect(answer.status).toBe(403)
  })
})

describe('the WebSocket decides at subscribe AND at every push', () => {
  it('pushes the report and writes a SECOND audit row, for the pushed exam', async () => {
    const before = await lastAuditId()
    const socket = await subscribeToPatient(platform.gateway.notificationUrl, PATIENT_UNDER_CARE, {
      ca: certificateAuthority,
      authorization: `Bearer ${platform.tokenFor(PHYSICIAN_WITH_CARE)}`,
    })
    try {
      // A assinatura já deixou uma linha. O identificador dela é o PACIENTE,
      // porque é isso que foi autorizado.
      const afterSubscribe = await auditRowsSince(before)
      expect(afterSubscribe).toHaveLength(1)
      expect(afterSubscribe[0]).toMatchObject({
        resource: 'exam',
        resource_id: PATIENT_UNDER_CARE,
        transport: 'websocket',
        decision: 'allow',
      })

      // Um exame NOVO, pedido e laudado pelo gateway. Ele não existia quando a
      // assinatura foi autorizada — é exatamente o recurso que uma decisão
      // tomada só no `subscribe` estaria liberando sem ter visto.
      const requested = await through('POST', '/exams', {
        actor: PHYSICIAN_WITH_CARE,
        body: examBody(PATIENT_UNDER_CARE),
      })
      expect(requested.status).toBe(201)
      const examId = (requested.body as { examId: string }).examId

      const reported = await through('POST', `/exams/${examId}/report`, {
        actor: PHYSICIAN_WITH_CARE,
        body: {
          conclusion: 'Within the synthetic reference range',
          signedBy: 'CRM/MG 100001',
          reportedOn: '2026-04-01',
          measurements: [{ analyteCode: 'ANA-0003', value: '84.000' }],
        },
      })
      expect(reported.status).toBe(201)

      // ESPERADO POR EVENTO, nunca por `sleep`.
      const pushed = await socket.next(
        (message) => message.type === 'exam.result.ready' && message.examId === examId,
      )
      expect(pushed).toMatchObject({ examId, patientId: PATIENT_UNDER_CARE })

      const rows = await auditRowsSince(before)
      const pushes = rows.filter(
        (row) => row.transport === 'websocket' && row.resource_id === examId,
      )
      // A SEGUNDA DECISÃO, com nome e com linha: o recurso auditado é o
      // EXAME empurrado, não o paciente assinado. Um gateway que decidisse só
      // no `subscribe` não teria esta linha.
      expect(pushes).toHaveLength(1)
      expect(pushes[0]).toMatchObject({
        resource: 'exam',
        action: 'read',
        policy: 'physician.exam.read',
        decision: 'allow',
      })
    } finally {
      await socket.close()
    }
  })

  it('refuses the subscription of a physician who does not care for the patient', async () => {
    await expect(
      subscribeToPatient(platform.gateway.notificationUrl, PATIENT_UNDER_CARE, {
        ca: certificateAuthority,
        authorization: `Bearer ${platform.tokenFor(PHYSICIAN_WITHOUT_CARE)}`,
        waitMilliseconds: 10_000,
      }),
    ).rejects.toThrow(/forbidden/)
  })

  it('refuses the upgrade itself when there is no token at all', async () => {
    await expect(
      subscribeToPatient(platform.gateway.notificationUrl, PATIENT_UNDER_CARE, {
        ca: certificateAuthority,
        waitMilliseconds: 10_000,
      }),
    ).rejects.toThrow(/401/)
  })
})
