// `yarn demo:prescription` — uma prescrição atravessando os dois serviços,
// com a saída colável no relatório da fase.
//
// POR QUE ELE EXISTE. A definição de pronto do plano exige "uma resposta
// COLADA DE SERVIDOR RODANDO — não escrita à mão". A lição dos 27 testes
// verdes com o servidor respondendo 500 vale inteira, e um README com uma
// saída inventada é a versão de prosa do mesmo defeito.
//
// O QUE ELE NÃO FAZ: ele não reinicia o banco. Rodá-lo duas vezes cria duas
// prescrições, com identificadores diferentes, e isso é o certo — ele é uma
// demonstração, não uma medição. Quem precisa de repetibilidade byte a byte é
// `benchmark/patient-history/`, e aquele sim reinicia.
//
// NENHUM `sleep`. O que move as mensagens é `POST /internal/messaging/pump`,
// chamado explicitamente, e o laço para quando os dois serviços dizem que não
// têm mais o que fazer. É o mesmo caminho que a suíte e o benchmark usam.
import { jsonCall } from '@hospital/messaging'
import { internalTls } from './internal-tls.ts'
import { localEnvironment, type Environment } from '@hospital/persistence'

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${variable} is not set`)
  }
  return value
}

function out(line: string): void {
  process.stdout.write(`${line}\n`)
}

interface Call {
  readonly status: number
  readonly body: unknown
}

// A CA INTERNA, quando ela existe. Desde a Fase 3b os serviços atendem TLS no
// compose, e um cliente do host precisa dizer em qual raiz confia — o armazém
// do sistema não conhece esta, e não deve. Ausente, tudo continua em texto
// claro, que é como a suíte e o benchmark rodam.
const tls = internalTls()

async function call(method: string, url: string, body?: unknown): Promise<Call> {
  const outcome = await jsonCall(url, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(tls.certificateAuthority === null ? {} : { ca: tls.certificateAuthority }),
  })
  out(`  ${method.padEnd(4)} ${url}`)
  out(`  ${String(outcome.status).padEnd(4)} ${JSON.stringify(outcome.body)}`)
  if (outcome.status >= 400) throw new Error(`${method} ${url} answered ${outcome.status}`)
  return { status: outcome.status, body: outcome.body }
}

interface PumpBody {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
}

interface IssuedBody {
  readonly prescriptionId: string
  readonly sagaId: string
  readonly status: string
}

async function main(): Promise<void> {
  const environment = localEnvironment()
  const ehr = `${tls.scheme}://${required(environment, 'EHR_HTTP_HOST')}:${required(environment, 'EHR_HTTP_PORT')}`
  const pharmacy = `${tls.scheme}://${required(environment, 'PHARMACY_HTTP_HOST')}:${required(environment, 'PHARMACY_HTTP_PORT')}`

  out('A prescription crossing two services, two processes, one broker and two database roles.')
  out('')
  out('1. The EHR issues it. The aggregate ported from clean-vs-ddd evaluates the clinical')
  out('   invariants, and state and event are committed in the SAME transaction.')
  const issued = (
    await call('POST', `${ehr}/prescriptions`, {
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
    })
  ).body as IssuedBody
  out('       ^ the answer says PENDING. Nothing was dispensed yet, and the HTTP call did not')
  out('         wait for the pharmacy. That is the outbox doing its job.')
  out('')

  out('2. The messaging pump is driven EXPLICITLY. No timer, no sleep: each drive publishes')
  out('   what is pending and drains what has arrived, and the loop stops by exhaustion.')
  for (let drive = 1; drive <= 8; drive += 1) {
    const ehrPump = (await callQuiet('POST', `${ehr}/internal/messaging/pump`)) as PumpBody
    const pharmacyPump = (await callQuiet(
      'POST',
      `${pharmacy}/internal/messaging/pump`,
    )) as PumpBody
    const moved =
      ehrPump.published.length +
      ehrPump.handled.length +
      pharmacyPump.published.length +
      pharmacyPump.handled.length
    out(
      `  drive ${drive}  ehr      published [${ehrPump.published.join(', ')}]` +
        `  handled [${ehrPump.handled.join(', ')}]`,
    )
    out(
      `           pharmacy published [${pharmacyPump.published.join(', ')}]` +
        `  handled [${pharmacyPump.handled.join(', ')}]`,
    )
    for (const failure of [...ehrPump.failed, ...pharmacyPump.failed]) {
      out(`           REFUSED ${failure.messageId}: ${failure.reason}`)
    }
    if (moved === 0) break
  }
  out('')

  out('3. The EHR side of the story, read from the EHR.')
  await call('GET', `${ehr}/prescriptions/${issued.prescriptionId}`)
  out('')
  out('4. The pharmacy side, read from the pharmacy — by PRESCRIPTION id, because the')
  out('   pharmacy has no notion of a patient.')
  await call('GET', `${pharmacy}/dispensations?prescriptionIds=${issued.prescriptionId}`)
  await call('GET', `${pharmacy}/stock?medicationIds=MED-00001`)
  out('')
  out('The EHR never read a pharmacy table and the pharmacy never read an EHR table: the')
  out('database would refuse either with 42501. Everything that crossed went over gRPC and')
  out('over the broker.')
  out('')
  out('THIS IS THE HAPPY PATH OF THE CHOREOGRAPHED SAGA, and it is only half of what phase 2')
  out('built. Nothing failed here, so nothing compensated. `yarn demo:saga` runs the same four')
  out('steps under the MEDIATOR as well, and then makes the pharmacy refuse — and the shelf')
  out('comes back to exactly what it was.')
}

async function callQuiet(method: string, url: string): Promise<unknown> {
  const outcome = await jsonCall(url, {
    method,
    ...(tls.certificateAuthority === null ? {} : { ca: tls.certificateAuthority }),
  })
  if (outcome.status >= 400) {
    throw new Error(`${method} ${url} answered ${outcome.status}: ${JSON.stringify(outcome.body)}`)
  }
  return outcome.body
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
