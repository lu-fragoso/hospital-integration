// `yarn demo:gateway` — o fluxo autenticado ponta a ponta, com token REAL do
// Keycloak, contra a plataforma inteira de pé.
//
// Ele roda contra o `docker compose up` PADRÃO — sem a sobreposição `dev` —,
// porque é exatamente isso que ele existe para mostrar: as portas dos quatro
// serviços NÃO estão publicadas, e tudo passa pela 4000.
//
//     docker compose up -d --build --wait
//     yarn db:migrate
//     yarn demo:gateway
//
// A ordem do roteiro é a da §7.5:
//
//   1. o token, pedido ao Keycloak pelo fluxo de senha, com as reivindicações
//      que o realm monta a partir dos atributos do usuário;
//   2. uma leitura AUTORIZADA, pelas três superfícies do mesmo recurso;
//   3. uma leitura NEGADA por RBAC — o médico que não cuida daquele paciente;
//   4. a LINHA DE AUDITORIA de cada uma, lida do Postgres;
//   5. o comando gRPC, autorizado e negado;
//   6. o `curl` que não conecta, porque os serviços não publicam porta.
import { Buffer } from 'node:buffer'
import * as grpc from '@grpc/grpc-js'
import {
  COMPOSED_EXAM_LIST_QUERY,
  loadPharmacyPackageDefinition,
  PHARMACY_SERVICE_NAME,
} from '@hospital/contracts'
import { httpCall, jsonCall } from '@hospital/messaging'
import { connectAs, localEnvironment, type Environment } from '@hospital/persistence'
import { subscribeToPatient } from '@hospital/laboratory'
import { claimsOf, tokenFromKeycloak } from './keycloak.ts'
import { internalTls } from './internal-tls.ts'

const PATIENT = 'PAT-0001'

function write(line = ''): void {
  process.stdout.write(`${line}\n`)
}

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${variable} must be set; see env/host.env`)
  }
  return value
}

async function main(): Promise<void> {
  const environment = localEnvironment()
  const tls = internalTls()
  if (tls.certificateAuthority === null) {
    throw new Error(
      'the internal CA is not in ./.tls. The compose generates it on startup and mounts the ' +
        'directory from the host — run "docker compose up -d --wait" first.',
    )
  }
  const ca = tls.certificateAuthority
  const gateway = `https://${required(environment, 'GATEWAY_HTTP_HOST')}:${required(environment, 'GATEWAY_HTTP_PORT')}`
  const grpcAddress = `${required(environment, 'GATEWAY_HTTP_HOST')}:${required(environment, 'GATEWAY_GRPC_PORT')}`

  // ─── 1. O TOKEN ──────────────────────────────────────────────────────────
  write('1. A REAL TOKEN, from the Keycloak in the compose, by the password grant.')
  const physicianToken = await tokenFromKeycloak('dr.alves', 'dr.alves', environment)
  const strangerToken = await tokenFromKeycloak('dr.bueno', 'dr.bueno', environment)
  const pharmacistToken = await tokenFromKeycloak('farm.costa', 'farm.costa', environment)
  const claims = claimsOf(physicianToken)
  write(`  iss  ${String(claims['iss'])}`)
  write(`  aud  ${JSON.stringify(claims['aud'])}`)
  write(`  sub  ${String(claims['sub'])}`)
  write(`  roles ${JSON.stringify((claims['realm_access'] as { roles?: unknown })?.roles)}`)
  write(`  practitioner_id     ${String(claims['practitioner_id'])}`)
  write(`  patients_under_care ${JSON.stringify(claims['patients_under_care'])}`)
  write('')

  const authorized = { authorization: `Bearer ${physicianToken}` }
  const unauthorized = { authorization: `Bearer ${strangerToken}` }

  // ─── 2. A LEITURA AUTORIZADA, nos três transportes do mesmo recurso ──────
  write('2. THE SAME RESOURCE, THROUGH THREE TRANSPORTS, with the same token.')
  const rest = await jsonCall(`${gateway}/patients/${PATIENT}/exams`, { ca, headers: authorized })
  write(`  REST      ${rest.status}  ${JSON.stringify(rest.body).slice(0, 160)}`)

  const graphql = await jsonCall(`${gateway}/graphql`, {
    method: 'POST',
    ca,
    headers: authorized,
    body: JSON.stringify({ query: COMPOSED_EXAM_LIST_QUERY, variables: { patientId: PATIENT } }),
  })
  write(`  GraphQL   ${graphql.status}  ${JSON.stringify(graphql.body).slice(0, 160)}`)

  const socket = await subscribeToPatient(`wss://${required(environment, 'GATEWAY_HTTP_HOST')}:${required(environment, 'GATEWAY_HTTP_PORT')}/notifications`, PATIENT, {
    ca,
    authorization: authorized.authorization,
  })
  write(`  WebSocket subscribed to ${PATIENT}`)
  await socket.close()
  write('')

  // ─── 2b. O MODELO DE LEITURA, da Fase 4 ─────────────────────────────────
  //
  // A MESMA PERGUNTA QUE O FAN-OUT RESPONDE EM TRÊS REQUISIÇÕES, por UMA, e
  // atrás da mesma entrada única.
  //
  // O CONTADOR DE LEITURAS É OPERAÇÃO, não superfície pública: ele mora sob
  // `/internal/` e o gateway deliberadamente não o expõe. No perfil padrão a
  // porta do modelo de leitura não é publicada ao host — é a mesma propriedade
  // que o passo 6 desta saída demonstra —, então esta parte da demonstração só
  // tem número com a sobreposição de desenvolvimento. Quando ela não tiver, a
  // saída DIZ ISSO em vez de inventar um número.
  write('2b. THE COMPOSED PATIENT HISTORY, through the gateway, in ONE request.')
  const readModel = `https://${required(environment, 'READMODEL_HTTP_HOST')}:${required(environment, 'READMODEL_HTTP_PORT')}`
  const reads = async (): Promise<number | null> => {
    try {
      const answer = await jsonCall(`${readModel}/internal/projection/reads`, { ca })
      return (answer.body as { reads: number }).reads
    } catch {
      return null
    }
  }
  // A projeção é acionada por CHAMADA, como todo o resto da mensageria aqui.
  await jsonCall(`${readModel}/internal/messaging/pump`, { method: 'POST', ca }).catch(() => null)
  const readsBefore = await reads()
  const history = await jsonCall(`${gateway}/patients/${PATIENT}/history`, {
    ca,
    headers: authorized,
  })
  const readsAfter = await reads()
  write(`  REST      ${history.status}  ${JSON.stringify(history.body)}`)
  // UM HISTÓRICO VAZIO AQUI NÃO É DEFEITO, É A PROPRIEDADE DESTA FASE. A
  // projeção é acionada por CHAMADA, nunca por temporizador: num banco recém
  // migrado ela está seis eventos atrasada e responde vazio até alguém a
  // acionar. No perfil padrão a porta de operação dela não é publicada, então
  // a linha acima só enche depois de `yarn demo:readmodel` com a sobreposição
  // de desenvolvimento — ou depois do benchmark.
  if ((history.body as { entries?: unknown[] }).entries?.length === 0) {
    write(
      '  the history is EMPTY, and that is the phase: a freshly migrated read model is six ' +
        'events behind and converges only when its consumer is driven',
    )
  }
  write(
    readsBefore === null || readsAfter === null
      ? '  database reads to answer it: the operational port is not published in the default ' +
          'profile. Run with docker-compose.dev.yml, or read it from benchmark/patient-history'
      : `  database reads to answer it: ${readsAfter - readsBefore}   ` +
          '(counted by the Kysely driver inside the read model process)',
  )
  const deniedHistory = await jsonCall(`${gateway}/patients/${PATIENT}/history`, {
    ca,
    headers: unauthorized,
  })
  const readsAfterDenial = await reads()
  write(
    `  and for a physician responsible for somebody else: ${deniedHistory.status} ` +
      `${JSON.stringify(deniedHistory.body)}`,
  )
  write(
    readsAfter === null || readsAfterDenial === null
      ? '  the denial touches the read model not at all: the decision happens before it is called'
      : `  the denial cost ${readsAfterDenial - readsAfter} reads of the read model: the ` +
          'decision happens BEFORE it is touched',
  )
  write('')

  // ─── 3. A NEGAÇÃO POR RBAC ───────────────────────────────────────────────
  write('3. THE SAME REQUEST, by a physician who is responsible for somebody else.')
  const denied = await jsonCall(`${gateway}/patients/${PATIENT}/exams`, {
    ca,
    headers: unauthorized,
  })
  write(`  REST      ${denied.status}  ${JSON.stringify(denied.body)}`)
  const deniedGraphql = await jsonCall(`${gateway}/graphql`, {
    method: 'POST',
    ca,
    headers: unauthorized,
    body: JSON.stringify({ query: COMPOSED_EXAM_LIST_QUERY, variables: { patientId: PATIENT } }),
  })
  write(`  GraphQL   ${deniedGraphql.status}  ${JSON.stringify(deniedGraphql.body)}`)
  write('')

  // ─── 4. A TRILHA ─────────────────────────────────────────────────────────
  write('4. THE AUDIT ROWS these requests left, read from Postgres as gateway_app.')
  const audit = await connectAs('gateway_app', environment)
  try {
    const rows = await audit.query<Record<string, string>>(
      `SELECT subject, resource, resource_id, action, transport, policy, decision
         FROM audit.access_log ORDER BY id DESC LIMIT 5`,
    )
    for (const row of [...rows.rows].reverse()) {
      write(
        `  ${row['decision']?.padEnd(5) ?? ''} ${row['transport']?.padEnd(9) ?? ''} ` +
          `${row['resource']}/${row['resource_id']}  by ${row['subject']}  policy=${row['policy']}`,
      )
    }
    const update = await audit
      .query("UPDATE audit.access_log SET decision = 'allow'")
      .then(() => null)
      .catch((error: unknown) => error as { code?: string })
    write(`  and the gateway cannot rewrite it: SQLSTATE ${update?.code ?? 'NONE — THIS IS A BUG'}`)
  } finally {
    await audit.end()
  }
  write('')

  // ─── 5. O gRPC ───────────────────────────────────────────────────────────
  write('5. THE FOURTH TRANSPORT: a pharmacy command over gRPC, through the gateway.')
  const definition = loadPharmacyPackageDefinition()
  const service = definition[PHARMACY_SERVICE_NAME]
  if (service === undefined) throw new Error(`${PHARMACY_SERVICE_NAME} is not in pharmacy.proto`)
  const Constructor = grpc.makeClientConstructor(
    service as grpc.ServiceDefinition,
    'PharmacyCommandService',
  )
  const client = new Constructor(
    grpcAddress,
    grpc.credentials.createSsl(Buffer.from(ca, 'utf8')),
  ) as grpc.Client & Record<string, unknown>

  async function reserve(token: string, label: string): Promise<void> {
    const metadata = new grpc.Metadata()
    metadata.set('authorization', `Bearer ${token}`)
    await new Promise<void>((resolve) => {
      const call = client['ReserveStock'] as (
        request: unknown,
        options: grpc.Metadata,
        done: (error: grpc.ServiceError | null, value?: Record<string, unknown>) => void,
      ) => void
      call.call(
        client,
        {
          saga_id: `SAGA-DEMO-${label}`,
          prescription_id: 'PRE-00001',
          items: [{ medication_id: 'MED-00001', quantity: 1 }],
        },
        metadata,
        (error, value) => {
          write(
            error === null
              ? `  ${label.padEnd(12)} OK      ${JSON.stringify(value)}`
              : `  ${label.padEnd(12)} ${grpc.status[error.code]}  ${error.details}`,
          )
          resolve()
        },
      )
    })
  }
  await reserve(pharmacistToken, 'pharmacist')
  await reserve(physicianToken, 'physician')
  client.close()
  write('')

  // ─── 6. A ENTRADA ÚNICA ──────────────────────────────────────────────────
  write('6. AND THE SERVICES BEHIND IT PUBLISH NO PORT AT ALL.')
  for (const port of ['EHR_HTTP_PORT', 'LABORATORY_HTTP_PORT', 'ORCHESTRATOR_HTTP_PORT']) {
    const number = required(environment, port)
    try {
      await httpCall(`http://127.0.0.1:${number}/health`, { timeoutMilliseconds: 3_000 })
      write(`  port ${number} ANSWERED — the dev overlay is up, and the proof is not being made`)
    } catch {
      write(`  port ${number} did not connect`)
    }
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
