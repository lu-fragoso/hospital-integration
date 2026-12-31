// `yarn demo:readmodel` — a inconsistência, a convergência e o
// reprocessamento, ao vivo, com a saída colável no relatório da fase.
//
// POR QUE ELE EXISTE. A definição de pronto do plano exige "uma resposta
// COLADA DE SERVIDOR RODANDO — não escrita à mão", e a alegação desta fase é
// das que mais merecem isso: um modelo de leitura que está SEMPRE fresco numa
// demonstração é um modelo de leitura que está sendo atualizado dentro da
// escrita.
//
// A ORDEM DOS PASSOS É A DEMONSTRAÇÃO, e inverter dois deles a destrói:
//
//   1. levar tudo a quiescência — inclusive a projeção;
//   2. escrever, e bombear SÓ o lado de escrita;
//   3. OLHAR: o modelo está atrasado e responde o estado anterior;
//   4. acionar o consumidor;
//   5. olhar de novo.
//
// NENHUM `sleep`. O que move as mensagens é `POST /internal/messaging/pump`,
// chamado explicitamente, nos dois lados — o mesmo caminho que a suíte e o
// benchmark usam.
//
// ELE NÃO REINICIA O BANCO. Rodá-lo duas vezes cria duas prescrições, com
// identificadores diferentes, e isso é o certo: ele é uma demonstração, não
// uma medição. Quem precisa de repetibilidade byte a byte é
// `benchmark/patient-history/`.
//
// ELE PRECISA DA SOBREPOSIÇÃO DE DESENVOLVIMENTO, como `demo:prescription`: as
// portas internas (4010 e 4050) não são publicadas no perfil padrão, porque "o
// gateway é a única entrada" é uma propriedade verificável e não uma frase.
import { jsonCall } from '@hospital/messaging'
import { localEnvironment, type Environment } from '@hospital/persistence'
import { internalTls } from './internal-tls.ts'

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

const tls = internalTls()

async function call(method: string, url: string, body?: unknown): Promise<unknown> {
  const outcome = await jsonCall(url, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(tls.certificateAuthority === null ? {} : { ca: tls.certificateAuthority }),
  })
  if (outcome.status >= 400) {
    throw new Error(`${method} ${url} answered ${outcome.status}: ${JSON.stringify(outcome.body)}`)
  }
  return outcome.body
}

const PATIENT = 'PAT-0001'

interface Status {
  readonly eventsBehind: number
  readonly queueDepth: number
  readonly journalHead: number
  readonly appliedPosition: number
}

interface Entry {
  readonly kind: string
  readonly entryId: string
  readonly status: string
  readonly linkedId: string | null
}

interface History {
  readonly patientId: string
  readonly entries: readonly Entry[]
}

function render(history: History): string {
  return history.entries
    .map((entry) => `${entry.entryId}:${entry.status}${entry.linkedId === null ? '' : `/${entry.linkedId}`}`)
    .join('  ')
}

async function main(): Promise<void> {
  const environment = localEnvironment()
  const ehr = `${tls.scheme}://${required(environment, 'EHR_HTTP_HOST')}:${required(environment, 'EHR_HTTP_PORT')}`
  const pharmacy = `${tls.scheme}://${required(environment, 'PHARMACY_HTTP_HOST')}:${required(environment, 'PHARMACY_HTTP_PORT')}`
  const readmodel = `${tls.scheme}://${required(environment, 'READMODEL_HTTP_HOST')}:${required(environment, 'READMODEL_HTTP_PORT')}`

  const driveWriteSide = async (): Promise<void> => {
    for (let round = 0; round < 8; round += 1) {
      const one = (await call('POST', `${ehr}/internal/messaging/pump`)) as {
        published: readonly string[]
        handled: readonly string[]
      }
      const other = (await call('POST', `${pharmacy}/internal/messaging/pump`)) as {
        published: readonly string[]
        handled: readonly string[]
      }
      const moved =
        one.published.length + one.handled.length + other.published.length + other.handled.length
      if (moved === 0) return
    }
    throw new Error('the write side never settled')
  }
  const driveProjection = async (): Promise<number> => {
    let applied = 0
    for (let round = 0; round < 8; round += 1) {
      const report = (await call('POST', `${readmodel}/internal/messaging/pump`)) as {
        handled: readonly string[]
        projection: { applied: number }
      }
      applied += report.projection.applied
      if (report.handled.length === 0 && report.projection.applied === 0) return applied
    }
    throw new Error('the projection never settled')
  }
  const status = async (): Promise<Status> =>
    (await call('GET', `${readmodel}/internal/projection/status`)) as Status
  const history = async (): Promise<History> =>
    (await call('GET', `${readmodel}/patients/${PATIENT}/history`)) as History

  out('1. EVERYTHING QUIET FIRST. The read model is driven until it has nothing left.')
  await driveWriteSide()
  await driveProjection()
  const quiet = await status()
  const before = await history()
  out(`  eventsBehind ${quiet.eventsBehind}  (queue ${quiet.queueDepth}, journal ${quiet.journalHead}, applied ${quiet.appliedPosition})`)
  out(`  history      ${render(before)}`)
  out('')

  out('2. A WRITE, and the WRITE SIDE ONLY is pumped. The projection is NOT driven.')
  const issued = (await call('POST', `${ehr}/prescriptions`, {
    patientId: PATIENT,
    prescriberCrm: 'CRM/MG 100001',
    issuedOn: '2026-03-01',
    lines: [
      {
        medicationId: 'MED-00001',
        quantity: 2,
        dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
      },
    ],
  })) as { prescriptionId: string; status: string }
  await driveWriteSide()
  out(`  the EHR answered ${issued.prescriptionId} as "${issued.status}"`)
  out('')

  out('3. NOW LOOK. This is the inconsistency, and it is the point of the phase.')
  const behind = await status()
  const stale = await history()
  out(`  eventsBehind ${behind.eventsBehind}  (queue ${behind.queueDepth}, journal ${behind.journalHead}, applied ${behind.appliedPosition})`)
  out(`  history      ${render(stale)}`)
  out(
    `  the read model ${stale.entries.some((entry) => entry.entryId === issued.prescriptionId) ? 'KNOWS' : 'DOES NOT KNOW'} ${issued.prescriptionId}, and the write side does`,
  )
  out('')

  out('4. DRIVE THE CONSUMER. Nothing else changed between step 3 and here.')
  const applied = await driveProjection()
  const caughtUp = await status()
  const fresh = await history()
  out(`  applied ${applied} journal entries`)
  out(`  eventsBehind ${caughtUp.eventsBehind}`)
  out(`  history      ${render(fresh)}`)
  out('')

  out('5. REPROCESSING. The projection is emptied and rebuilt from its own journal.')
  const rebuilt = (await call('POST', `${readmodel}/internal/projection/rebuild`)) as {
    rowsBefore: number
    rowsAfterClear: number
    rowsAfterReplay: number
    journalEntriesReplayed: number
  }
  const afterRebuild = await history()
  out(
    `  rows ${rebuilt.rowsBefore} -> ${rebuilt.rowsAfterClear} (emptied) -> ${rebuilt.rowsAfterReplay}, ` +
      `replaying ${rebuilt.journalEntriesReplayed} journal entries`,
  )
  out(`  history      ${render(afterRebuild)}`)
  out(
    `  identical to before the rebuild: ${render(afterRebuild) === render(fresh) ? 'yes' : 'NO'}`,
  )
  out('')

  out('6. AND THE SAME QUESTION, by the fan-out, against the two other services.')
  const prescriptions = (await call('GET', `${ehr}/patients/${PATIENT}/prescriptions`)) as {
    prescriptions: readonly { prescriptionId: string; status: string }[]
  }
  const ids = prescriptions.prescriptions.map((entry) => entry.prescriptionId)
  const dispensations = (await call(
    'GET',
    `${pharmacy}/dispensations?prescriptionIds=${encodeURIComponent(ids.join(','))}`,
  )) as { dispensations: readonly { prescriptionId: string; dispensationId: string }[] }
  out(`  2 requests to 2 services (a third would be the laboratory, for the exams)`)
  out(`  ehr        ${ids.length} prescriptions`)
  out(`  pharmacy   ${dispensations.dispensations.length} dispensations, asked with the ids the EHR answered`)
  out('  the read model answered the SAME question in 1 request, against 1 service, with 1 read.')
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
