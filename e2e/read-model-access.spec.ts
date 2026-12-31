// A TRILHA DE AUDITORIA ESTENDIDA ÀS CONSULTAS DO MODELO DE LEITURA.
//
// A §7.5 pede "quem acessou qual prontuário e quando", e isso é LEITURA. A
// Fase 3b pôs a trilha no gateway, onde as leituras passam. A Fase 4
// acrescentou a leitura que fecha a narrativa da §7.3 — o histórico completo
// de um paciente, respondido por um processo que não é serviço de negócio
// nenhum — e ela não podia nascer fora da trilha.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE ESTE ARQUIVO PROVA, e a terceira é a que ninguém escreve.
//
//   1. A ROTA DECIDE POR RECURSO. O médico responsável lê; o médico de outro
//      paciente NÃO lê; o próprio paciente lê o seu e nada mais; o
//      farmacêutico não lê nada — histórico composto é prontuário, e a §7.5
//      diz que ele não vê prontuário.
//   2. CADA LEITURA DEIXA EXATAMENTE UMA LINHA, com o recurso `patient_history`
//      e a política que decidiu. Uma trilha que registra a permissão e não a
//      negação é uma trilha que não serve para auditar.
//   3. A DECISÃO ACONTECE ANTES DO MODELO DE LEITURA SER TOCADO. Uma negação
//      não pode custar uma leitura: se ela custasse, o gateway estaria lendo o
//      recurso para decidir se pode lê-lo. O contador de consultas do processo
//      do modelo de leitura é lido antes e depois, e numa negação ele NÃO se
//      move.
//
// Ele mora em `e2e/` e não ao lado do gateway porque precisa do pacote do
// modelo de leitura para ler o contador, e `services-do-not-import-each-other`
// proíbe um serviço de importar outro — inclusive de um `.spec.ts`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Client as PgClient } from 'pg'
import { jsonCall } from '@hospital/messaging'
import { connectAs, localEnvironment, resetToSeed, type Environment } from '@hospital/persistence'
import { readTlsMaterial } from '@hospital/security'
import {
  OTHER_PATIENT,
  PATIENT_HIMSELF,
  PATIENT_NOT_UNDER_CARE,
  PATIENT_UNDER_CARE,
  PHARMACIST,
  PHYSICIAN_WITHOUT_CARE,
  PHYSICIAN_WITH_CARE,
  type Actor,
} from '@hospital/security/testing'
import {
  GATEWAY_SUITE_PORTS,
  GATEWAY_SUITE_TLS_DIRECTORY,
  startPlatform,
  type StartedPlatform,
} from '@hospital/gateway/testing'

const environment: Environment = localEnvironment()
const UNDER_CARE = PATIENT_UNDER_CARE
const NOT_UNDER_CARE = PATIENT_NOT_UNDER_CARE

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
  await resetToSeed(environment)
})

interface Answer {
  readonly status: number
  readonly body: unknown
}

async function history(patientId: string, actor: Actor): Promise<Answer> {
  const outcome = await jsonCall(
    `${platform.gateway.baseUrl}/patients/${patientId}/history`,
    {
      method: 'GET',
      ca: certificateAuthority,
      headers: { authorization: `Bearer ${platform.tokenFor(actor)}` },
    },
  )
  return { status: outcome.status, body: outcome.body }
}

/**
 * O endereço do modelo de leitura NESTA bancada, para ler o contador de
 * consultas dele.
 *
 * Ele é alcançado DIRETO e só por este teste: os clientes passam pelo gateway,
 * e o que se lê aqui é operação (`/internal/...`), que o gateway
 * deliberadamente não expõe.
 */
const READ_MODEL = `https://127.0.0.1:${GATEWAY_SUITE_PORTS.readModelHttp}`

async function readsSoFar(): Promise<number> {
  const outcome = await jsonCall(`${READ_MODEL}/internal/projection/reads`, {
    method: 'GET',
    ca: certificateAuthority,
  })
  return (outcome.body as { readonly reads: number }).reads
}

async function drive(): Promise<void> {
  await jsonCall(`${READ_MODEL}/internal/messaging/pump`, {
    method: 'POST',
    ca: certificateAuthority,
  })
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

async function lastAuditId(): Promise<string> {
  const result = await audit.query<{ id: string }>(
    'SELECT coalesce(max(id), 0) AS id FROM audit.access_log',
  )
  return result.rows[0]?.id ?? '0'
}

async function auditRowsSince(id: string): Promise<readonly AuditRow[]> {
  const result = await audit.query<AuditRow>(
    `SELECT subject, resource, resource_id, action, transport, policy, decision
       FROM audit.access_log WHERE id > $1 ORDER BY id`,
    [id],
  )
  return result.rows
}

describe('the read model answers through the gateway, and only to who may read it', () => {
  it('answers the physician responsible for the patient, in one request', async () => {
    await drive()
    const answer = await history(UNDER_CARE, PHYSICIAN_WITH_CARE)
    expect(answer.status).toBe(200)
    const body = answer.body as { readonly patientId: string; readonly entries: unknown[] }
    expect(body.patientId).toBe(UNDER_CARE)
    expect(body.entries.length).toBeGreaterThan(0)
  })

  it('refuses the physician responsible for somebody else: 403', async () => {
    // A NEGAÇÃO QUE A §7.5 CHAMA DE "a que todo mundo esquece". O paciente
    // existe; ele não é dele.
    const answer = await history(UNDER_CARE, PHYSICIAN_WITHOUT_CARE)
    expect(answer.status).toBe(403)
  })

  it('answers the patient about himself and refuses him about anybody else', async () => {
    expect((await history(UNDER_CARE, PATIENT_HIMSELF)).status).toBe(200)
    expect((await history(NOT_UNDER_CARE, PATIENT_HIMSELF)).status).toBe(403)
    expect((await history(UNDER_CARE, OTHER_PATIENT)).status).toBe(403)
  })

  it('refuses the pharmacist, because a composed history is a record and not a script', async () => {
    // Ele lê a RECEITA que chega ao balcão — e isso continua permitido. O que
    // ele não lê é o prontuário, e o histórico composto é prontuário.
    expect((await history(UNDER_CARE, PHARMACIST)).status).toBe(403)
  })
})

describe('every read of the read model leaves exactly one audit row', () => {
  it('writes the allow, with the resource, the instance and the policy that decided', async () => {
    const since = await lastAuditId()
    await history(UNDER_CARE, PHYSICIAN_WITH_CARE)
    const rows = await auditRowsSince(since)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      resource: 'patient_history',
      resource_id: UNDER_CARE,
      action: 'read',
      transport: 'rest',
      policy: 'physician.patient_history.read',
      decision: 'allow',
    })
  })

  it('writes the deny too, with the denial policy', async () => {
    // Uma trilha que registra a permissão e não a negação é uma trilha que não
    // serve para auditar: a pergunta interessante numa investigação é quem
    // TENTOU.
    const since = await lastAuditId()
    await history(UNDER_CARE, PHYSICIAN_WITHOUT_CARE)
    const rows = await auditRowsSince(since)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      resource: 'patient_history',
      resource_id: UNDER_CARE,
      decision: 'deny',
      policy: 'deny:patient_history.read',
    })
  })

  it('and the gateway cannot rewrite what it wrote: 42501', async () => {
    const failure = await audit
      .query("UPDATE audit.access_log SET decision = 'allow' WHERE resource = 'patient_history'")
      .then(() => null)
      .catch((error: { code?: string }) => error)
    expect(failure?.code).toBe('42501')
  })
})

describe('a denial costs no read of the read model', () => {
  it('does not touch the projection when the policy says no', async () => {
    // SE UMA NEGAÇÃO CUSTASSE UMA LEITURA, o gateway estaria lendo o recurso
    // para decidir se pode lê-lo — e a autorização por recurso viraria
    // autorização depois do fato. O contador é do driver do Kysely, dentro do
    // processo do modelo de leitura.
    const before = await readsSoFar()
    await history(UNDER_CARE, PHYSICIAN_WITHOUT_CARE)
    expect(await readsSoFar()).toBe(before)
  })

  it('CONTROL: an allowed read moves the counter by exactly one', async () => {
    // Sem este controle, "o contador não se moveu" poderia significar "este
    // contador nunca se move". E o UM é a alegação inteira desta fase: o
    // histórico completo de um paciente, respondido por UMA leitura.
    const before = await readsSoFar()
    const answer = await history(UNDER_CARE, PHYSICIAN_WITH_CARE)
    expect(answer.status).toBe(200)
    expect(await readsSoFar()).toBe(before + 1)
  })
})
