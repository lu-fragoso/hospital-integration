// `yarn demo:laboratory` — os dois transportes novos, contra o serviço de pé.
//
// Ele roda contra o `docker compose` com a sobreposição `dev` (que publica as
// portas ao host) e faz, nesta ordem:
//
//   1. abre a 4033 e ASSINA um paciente, esperando a confirmação POR EVENTO;
//   2. pede a VISÃO COMPOSTA de um exame na 4032 — uma ida e volta para exame,
//      painel, analitos, laudo e medições;
//   3. pede um exame novo e emite o laudo dele pela 4030;
//   4. ESPERA o empurrão na 4033 — por evento, nunca por `sleep`;
//   5. pede a visão composta do exame novo, agora com laudo.
//
// NENHUM `sleep` EM LUGAR NENHUM. Ver `apps/laboratory/src/client.ts`: as
// mensagens são enfileiradas desde a conexão, de modo que a ordem entre "o
// laudo saiu" e "alguém chamou `next()`" não importa. O prazo que existe é um
// cão de guarda — ele nunca produz sucesso, só uma falha com nome.
//
// A DEMONSTRAÇÃO ESCREVE NO BANCO, e por isso ela PEDE UM EXAME NOVO em vez de
// emitir o laudo de um do seed: assim ela é repetível, e rodá-la duas vezes
// não produz `409`.
import {
  graphqlPost,
  graphqlQuery,
  subscribeToPatient,
  COMPOSED_EXAM_QUERY,
} from '@hospital/laboratory'
import { localEnvironment } from '@hospital/persistence'
import { jsonCall } from '@hospital/messaging'
import { EXAM_RESULT_READY } from '@hospital/contracts'
import { internalTls } from './internal-tls.ts'

const SUBJECT_PATIENT = 'PAT-0001'
/** O painel do exame novo. `PNL-0002` tem UM analito, e o laudo mede aquele. */
const PANEL = 'PNL-0002'
const ANALYTE = 'ANA-0003'

function write(line = ''): void {
  process.stdout.write(`${line}\n`)
}

function endpointOf(variable: string, environment: Record<string, string | undefined>): string {
  const host = environment['LABORATORY_HTTP_HOST']
  const port = environment[variable]
  if (host === undefined || port === undefined) {
    throw new Error(`${variable} and LABORATORY_HTTP_HOST must be set; see env/host.env`)
  }
  return `${host}:${port}`
}

// A CA INTERNA, quando ela existe. Desde a Fase 3b as três portas do
// Laboratório atendem TLS no compose, e um cliente do host precisa dizer em
// qual raiz confia — o armazém do sistema não conhece esta, e não deve.
const tls = internalTls()

async function post(baseUrl: string, path: string, body: unknown): Promise<unknown> {
  const outcome = await jsonCall(`${baseUrl}${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    ...(tls.certificateAuthority === null ? {} : { ca: tls.certificateAuthority }),
  })
  if (outcome.status >= 400) {
    throw new Error(`POST ${baseUrl}${path} answered ${outcome.status}: ${JSON.stringify(outcome.body)}`)
  }
  return outcome.body
}

async function main(): Promise<void> {
  const environment = localEnvironment()
  const rest = `${tls.scheme}://${endpointOf('LABORATORY_HTTP_PORT', environment)}`
  const graphql = `${tls.scheme}://${endpointOf('LABORATORY_GRAPHQL_PORT', environment)}`
  const notifications = `${tls.socketScheme}://${endpointOf('LABORATORY_WS_PORT', environment)}`
  const graphqlOptions =
    tls.certificateAuthority === null ? {} : { ca: tls.certificateAuthority }

  write('1. SUBSCRIBE on the WebSocket (4033), and wait for the acknowledgement BY EVENT.')
  const socket = await subscribeToPatient(notifications, SUBJECT_PATIENT, graphqlOptions)
  write(`  subscribed to ${SUBJECT_PATIENT}`)
  write()

  write('2. THE COMPOSED VIEW on GraphQL (4032): exam, panel, analytes, report and')
  write('   measurements, in ONE round trip. REST would need five.')
  const composed = await graphqlQuery<{ exam: unknown }>(
    graphql,
    COMPOSED_EXAM_QUERY,
    { id: 'EXM-00001' },
    graphqlOptions,
  )
  write(JSON.stringify(composed, null, 2))
  write()

  write('3. THE 200 THAT IS NOT SUCCESS. The same query against an exam that does not')
  write('   exist answers HTTP 200 with a null body — which is why the client of this')
  write('   repository checks the body and not the status.')
  const missing = await graphqlPost(graphql, COMPOSED_EXAM_QUERY, { id: 'EXM-99999' }, graphqlOptions)
  write(`  HTTP ${missing.status}  ${missing.text}`)
  write()

  write('4. A NEW EXAM and its REPORT, over REST (4030).')
  const requested = (await post(rest, '/exams', {
    patientId: SUBJECT_PATIENT,
    panelCode: PANEL,
    requestedOn: '2026-03-01',
  })) as { examId: string }
  write(`  requested ${requested.examId}`)

  // A ESPERA É ARMADA ANTES DO COMANDO, e mesmo assim não haveria corrida: a
  // fila de `subscribeToPatient` guarda o que chegar antes. As duas defesas
  // são deliberadas — a ordem das chamadas não pode ser o que decide se a
  // demonstração funciona.
  const pushed = socket.next(
    (message) => message.type === EXAM_RESULT_READY && message.examId === requested.examId,
  )
  const emitted = (await post(rest, `/exams/${requested.examId}/report`, {
    conclusion: 'Within the synthetic reference range',
    signedBy: 'CRM/MG 100001',
    reportedOn: '2026-03-02',
    measurements: [{ analyteCode: ANALYTE, value: '84.000' }],
  })) as { reportId: string; notifiedSubscribers: number }
  write(`  reported  ${emitted.reportId}, written to ${emitted.notifiedSubscribers} socket(s)`)
  write()

  write('5. THE PUSH, received on the WebSocket. Waited for BY EVENT.')
  write(`  ${JSON.stringify(await pushed)}`)
  write()

  write('6. The composed view of the NEW exam, now with its report.')
  const after = await graphqlQuery<{ exam: unknown }>(
    graphql,
    COMPOSED_EXAM_QUERY,
    { id: requested.examId },
    graphqlOptions,
  )
  write(JSON.stringify(after, null, 2))

  await socket.close()
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
