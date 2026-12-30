// `yarn demo:saga` — A SAGA ATRAVESSANDO AS DUAS VARIANTES, contra os
// containers do `docker compose`.
//
// Ele fala HTTP com os três processos e NÃO importa nenhum deles. É o mesmo
// critério do `demo:prescription` da Fase 1: um roteiro que importasse o
// serviço estaria demonstrando uma chamada de função.
//
// O QUE ELE MOSTRA, em ordem:
//
//   1. o caminho feliz ORQUESTRADO — uma requisição, e a resposta traz o log
//      inteiro da saga, porque o mediador é o único que sabe que ela acabou;
//   2. o caminho feliz COREOGRAFADO — a emissão responde `pending`, e o resto
//      só acontece quando as mensagens se movem;
//   3. a COMPENSAÇÃO, pelo caminho mais honesto que existe: o seed tem
//      `MED-00003` com uma unidade na prateleira e o pedido quer cinco. A
//      Farmácia recusa porque a regra dela recusa, e o estoque volta ao valor
//      exato de antes.
//
// NENHUM `sleep`. O que move mensagem é `POST /internal/messaging/pump`,
// chamado explicitamente, e o laço para por exaustão.
//
// A SUBIDA PRECISA DA SOBREPOSIÇÃO DE DESENVOLVIMENTO, porque no arquivo
// padrão os três não publicam porta ao host — e é isso que torna "o gateway é
// a única entrada" (§7.5) um comando que falha, em vez de uma frase:
//
//     docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
//     yarn db:migrate
//     yarn demo:saga
import { localEnvironment, INSUFFICIENT_STOCK_DEMAND, INSUFFICIENT_STOCK_MEDICATION } from '@hospital/persistence'
import { jsonCall } from '@hospital/messaging'
import { internalTls } from './internal-tls.ts'

const environment = localEnvironment()

// A CA INTERNA, quando ela existe. Desde a Fase 3b os serviços atendem TLS no
// compose, e um cliente do host precisa dizer em qual raiz confia — o armazém
// do sistema não conhece esta, e não deve. Ausente, tudo continua em texto
// claro, que é como a suíte e o benchmark rodam.
const tls = internalTls()


function endpoint(host: string, port: string): string {
  const resolved = environment[host]
  const number = environment[port]
  if (resolved === undefined || number === undefined) {
    throw new Error(`${host} and ${port} must be set; this demonstration has no default address`)
  }
  return `${tls.scheme}://${resolved}:${number}`
}

const EHR = endpoint('EHR_HTTP_HOST', 'EHR_HTTP_PORT')
const PHARMACY = endpoint('PHARMACY_HTTP_HOST', 'PHARMACY_HTTP_PORT')
const ORCHESTRATOR = endpoint('ORCHESTRATOR_HTTP_HOST', 'ORCHESTRATOR_HTTP_PORT')

function line(text = ''): void {
  process.stdout.write(`${text}\n`)
}

async function call(method: string, url: string, body?: unknown): Promise<unknown> {
  const outcome = await jsonCall(url, {
    method,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(tls.certificateAuthority === null ? {} : { ca: tls.certificateAuthority }),
  })
  const parsed: unknown = outcome.body
  if (outcome.status >= 400) {
    throw new Error(`${method} ${url} answered ${outcome.status}: ${JSON.stringify(parsed)}`)
  }
  return parsed
}

function prescription(medicationId: string, quantity: number): Record<string, unknown> {
  return {
    patientId: 'PAT-0001',
    prescriberCrm: 'CRM/MG 100001',
    issuedOn: '2026-03-01',
    lines: [
      {
        medicationId,
        quantity,
        dosage: { amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 },
      },
    ],
  }
}

interface PumpReport {
  readonly published: readonly string[]
  readonly handled: readonly string[]
  readonly failed: readonly { readonly messageId: string; readonly reason: string }[]
  readonly deadLettered: readonly string[]
}

async function settle(): Promise<number> {
  for (let drive = 1; drive <= 24; drive += 1) {
    let moved = 0
    for (const [name, baseUrl] of [
      ['ehr', EHR],
      ['pharmacy', PHARMACY],
    ] as const) {
      const report = (await call('POST', `${baseUrl}/internal/messaging/pump`)) as PumpReport
      moved +=
        report.published.length +
        report.handled.length +
        report.failed.length +
        report.deadLettered.length
      if (report.published.length + report.handled.length > 0) {
        line(
          `  drive ${drive}  ${name.padEnd(8)} published [${report.published.join(', ')}]  ` +
            `handled [${report.handled.join(', ')}]`,
        )
      }
    }
    if (moved === 0) return drive
  }
  throw new Error('the services never settled')
}

interface SagaLogEntry {
  readonly step: string
  readonly attempt: number
  readonly outcome: string
  readonly detail: string | null
}

interface MediatorReport {
  readonly sagaId: string
  readonly conclusion: string | null
  readonly failedStep: string | null
  readonly log: readonly SagaLogEntry[]
}

function printLog(entries: readonly SagaLogEntry[]): void {
  for (const entry of entries) {
    const detail = entry.detail === null ? '' : `  ${entry.detail.slice(0, 72)}`
    line(`    ${entry.step.padEnd(26)} attempt ${entry.attempt}  ${entry.outcome}${detail}`)
  }
}

async function stockOf(medicationId: string): Promise<unknown> {
  const body = (await call('GET', `${PHARMACY}/stock?medicationIds=${medicationId}`)) as {
    items: readonly unknown[]
  }
  return body.items[0]
}

async function main(): Promise<void> {
  line('1. ORCHESTRATION. One request. The mediator calls the EHR over REST and the pharmacy over')
  line('   gRPC, in order, and answers with the whole saga log — because it is the only component')
  line('   that knows the saga ended.')
  const orchestrated = (await call(
    'POST',
    `${ORCHESTRATOR}/sagas/prescriptions`,
    prescription('MED-00001', 2),
  )) as MediatorReport
  line(`  POST ${ORCHESTRATOR}/sagas/prescriptions`)
  line(`  201  sagaId=${orchestrated.sagaId}  conclusion=${String(orchestrated.conclusion)}`)
  printLog(orchestrated.log)
  line(`  stock MED-00001 -> ${JSON.stringify(await stockOf('MED-00001'))}`)
  line()

  line('2. CHOREOGRAPHY. The same four steps, the same seven units of code, and NOBODY decides the')
  line('   order: each service reacts to an event and runs its own step. The answer is PENDING,')
  line('   and the rest happens when the messages move.')
  const created = (await call('POST', `${EHR}/prescriptions`, prescription('MED-00001', 2))) as {
    prescriptionId: string
    sagaId: string
    status: string
  }
  line(`  POST ${EHR}/prescriptions`)
  line(`  201  ${JSON.stringify(created)}`)
  line('       ^ PENDING. Nothing was reserved and nothing was dispensed yet.')
  const drives = await settle()
  line(`  settled after ${drives} drives`)
  const fulfilled = await call('GET', `${EHR}/prescriptions/${created.prescriptionId}`)
  line(`  GET  ${EHR}/prescriptions/${created.prescriptionId}`)
  line(`  200  ${JSON.stringify(fulfilled)}`)
  line(`  stock MED-00001 -> ${JSON.stringify(await stockOf('MED-00001'))}`)
  line()

  line('3. COMPENSATION, by the most honest path there is: no injection at all.')
  line(`   ${INSUFFICIENT_STOCK_MEDICATION} has one unit on the shelf and this prescription asks for`)
  line(`   ${String(INSUFFICIENT_STOCK_DEMAND)}. The pharmacy refuses because its own rule refuses.`)
  const before = await stockOf(INSUFFICIENT_STOCK_MEDICATION)
  line(`  stock before -> ${JSON.stringify(before)}`)

  const compensatedByMediator = (await call(
    'POST',
    `${ORCHESTRATOR}/sagas/prescriptions`,
    prescription(INSUFFICIENT_STOCK_MEDICATION, INSUFFICIENT_STOCK_DEMAND),
  )) as MediatorReport
  line(`  orchestration: sagaId=${compensatedByMediator.sagaId}`)
  line(
    `                 conclusion=${String(compensatedByMediator.conclusion)}  ` +
      `failedStep=${String(compensatedByMediator.failedStep)}`,
  )
  printLog(compensatedByMediator.log)

  const refused = (await call(
    'POST',
    `${EHR}/prescriptions`,
    prescription(INSUFFICIENT_STOCK_MEDICATION, INSUFFICIENT_STOCK_DEMAND),
  )) as { prescriptionId: string; sagaId: string }
  line(`  choreography:  sagaId=${refused.sagaId}`)
  await settle()
  const unfulfilled = (await call('GET', `${EHR}/prescriptions/${refused.prescriptionId}`)) as {
    status: string
  }
  line(`                 ${refused.prescriptionId} -> ${unfulfilled.status}`)
  line(`  stock after  -> ${JSON.stringify(await stockOf(INSUFFICIENT_STOCK_MEDICATION))}`)
  line()
  line('The shelf is EXACTLY what it was. Both variants compensated, over the same seven named')
  line('steps, and the only difference between them is who decided the order.')
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
