// "RESULTADO PRONTO", EMPURRADO — e nenhum `sleep` em lugar nenhum.
//
// A armadilha que este arquivo existe para não cair: um teste de WebSocket que
// faça "assine, emita o laudo, durma 200 ms, confira". Ele passa na máquina de
// quem escreveu, falha num CI frio, e a correção óbvia — dormir mais — deixa a
// suíte lenta E intermitente. Aqui tudo é esperado POR EVENTO, e as mensagens
// são enfileiradas desde a conexão para que nem a ordem das chamadas importe
// (ver `client.ts`).
//
// E A PROVA DE AUSÊNCIA, que é a parte que quase ninguém escreve. "O assinante
// do outro paciente NÃO recebeu" não se prova dormindo e olhando: prova-se
// mandando um SEGUNDO fato que ele DEVE receber e asserindo que a primeira
// mensagem que chega é o segundo. Se o primeiro tivesse vazado, ele estaria na
// frente da fila.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localEnvironment, resetToSeed } from '@hospital/persistence'
import { CountingClock, SequenceIdFactory } from '@hospital/messaging'
import { EXAM_RESULT_READY, SUBSCRIPTION_CONFIRMED } from '@hospital/contracts'
import { WebSocket } from 'ws'
import { openLaboratoryDatabase } from './database.ts'
import { ResultNotificationHub, type NotificationSink } from './notifications.ts'
import { startNotificationEndpoint, type NotificationEndpoint } from './websocket-server.ts'
import { subscribeToPatient, type SubscribedSocket } from './client.ts'
import { emitReport, type ReportEmissionDependencies } from './report-emission.ts'
import { requestExam } from './exam-request.ts'
import { ExamAlreadyReported } from './errors.ts'

const environment = localEnvironment()
const connection = openLaboratoryDatabase(environment)
const hub = new ResultNotificationHub()

let endpoint: NotificationEndpoint
let url = ''

const dependencies: ReportEmissionDependencies = {
  database: connection.database,
  clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
  reportIds: new SequenceIdFactory('report_number', 'RPT-', 5),
  eventIds: new SequenceIdFactory('event_number', 'EVT-LAB-', 5),
  hub,
}

const examIds = new SequenceIdFactory('exam_number', 'EXM-', 5)

async function freshExam(patientId: string): Promise<string> {
  const requested = await requestExam(
    {
      database: connection.database,
      clock: dependencies.clock,
      examIds,
      eventIds: dependencies.eventIds,
    },
    { patientId, panelCode: 'PNL-0002', requestedOn: '2026-03-01' },
  )
  return requested.examId
}

function reportOf(examId: string): Parameters<typeof emitReport>[1] {
  return {
    examId,
    conclusion: 'Within the synthetic reference range',
    signedBy: 'CRM/MG 100001',
    reportedOn: '2026-03-02',
    measurements: [{ analyteCode: 'ANA-0003', value: '84.000' }],
  }
}

beforeAll(async () => {
  await resetToSeed(environment)
  // Porta 0: o sistema operacional escolhe. Uma porta fixa colidiria com o
  // `docker compose` de quem roda a suíte com ele de pé.
  endpoint = await startNotificationEndpoint(hub, 0)
  url = `ws://127.0.0.1:${endpoint.port}`
})

afterAll(async () => {
  await endpoint.stop()
  await connection.database.destroy()
  await resetToSeed(environment)
})

describe('the hub routes by patient, and counts what it wrote', () => {
  it('writes only to the sinks subscribed to that patient', () => {
    const local = new ResultNotificationHub()
    const written: Record<string, string[]> = { one: [], two: [], other: [] }
    const sink = (name: string): NotificationSink => ({
      send: (text) => written[name]?.push(text),
    })
    local.subscribe(sink('one'), 'PAT-0001')
    local.subscribe(sink('two'), 'PAT-0001')
    local.subscribe(sink('other'), 'PAT-0002')

    const delivered = local.publish({
      type: EXAM_RESULT_READY,
      examId: 'EXM-00001',
      patientId: 'PAT-0001',
      panelCode: 'PNL-0001',
      reportId: 'RPT-00001',
      status: 'resulted',
    })

    expect(delivered).toBe(2)
    expect(written['one']).toHaveLength(1)
    expect(written['two']).toHaveLength(1)
    // O CONTROLE NEGATIVO: o assinante do outro paciente recebeu ZERO. Sem
    // ele, "entregou a dois" seria compatível com "entregou a todo mundo".
    expect(written['other']).toHaveLength(0)
    expect(local.subscribersOf('PAT-0001')).toBe(2)
  })

  it('replaces the subscription instead of accumulating it', () => {
    // Acumular faria um cliente que trocou de tela continuar recebendo o
    // paciente anterior — e ninguém notaria, porque o sintoma é notificação a
    // MAIS, não a menos.
    const local = new ResultNotificationHub()
    const sink: NotificationSink = { send: () => undefined }
    local.subscribe(sink, 'PAT-0001')
    local.subscribe(sink, 'PAT-0002')
    expect(local.subscriberCount).toBe(1)
    expect(local.subscribersOf('PAT-0001')).toBe(0)
    expect(local.subscribersOf('PAT-0002')).toBe(1)
  })

  it('forgets a sink, and a forgotten sink is never written to again', () => {
    const local = new ResultNotificationHub()
    let writes = 0
    const sink: NotificationSink = {
      send: () => {
        writes += 1
      },
    }
    local.subscribe(sink, 'PAT-0001')
    local.forget(sink)
    expect(local.subscriberCount).toBe(0)
    expect(
      local.publish({
        type: EXAM_RESULT_READY,
        examId: 'EXM-00001',
        patientId: 'PAT-0001',
        panelCode: 'PNL-0001',
        reportId: 'RPT-00001',
        status: 'resulted',
      }),
    ).toBe(0)
    expect(writes).toBe(0)
  })
})

describe('the socket speaks the contract', () => {
  it('acknowledges a subscription, which is what gives a test an event to wait for', async () => {
    const socket = await subscribeToPatient(url, 'PAT-0001')
    try {
      // `subscribeToPatient` já esperou a confirmação; esta linha prova que
      // ela existe e é a do paciente pedido, e não um eco qualquer.
      const again = await new Promise<string>((resolve) => {
        socket.socket.once('message', (raw: Buffer) => resolve(raw.toString()))
        socket.socket.send(JSON.stringify({ type: 'subscribe', patientId: 'PAT-0002' }))
      })
      expect(JSON.parse(again)).toEqual({
        type: SUBSCRIPTION_CONFIRMED,
        patientId: 'PAT-0002',
      })
    } finally {
      await socket.close()
    }
  })

  it('refuses a message it does not understand, with a reason', async () => {
    const socket = new WebSocket(url)
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once('open', () => resolve())
        socket.once('error', reject)
      })
      const refusal = await new Promise<string>((resolve) => {
        socket.once('message', (raw: Buffer) => resolve(raw.toString()))
        socket.send(JSON.stringify({ type: 'unsubscribe', patientId: 'PAT-0001' }))
      })
      // Recusar em silêncio deixaria o cliente esperando para sempre.
      expect(JSON.parse(refusal)).toEqual({
        type: 'error',
        message: expect.stringContaining('message.type must be "subscribe"'),
      })
    } finally {
      socket.terminate()
    }
  })

  it('tells a plain HTTP caller that this port is not for it', async () => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/health`)
    expect(response.status).toBe(426)
    expect(await response.text()).toContain('NotAnUpgrade')
  })
})

describe('the result-ready push, end to end', () => {
  it('reaches the subscriber of that patient, with the exam and the report named', async () => {
    const socket = await subscribeToPatient(url, 'PAT-0001')
    try {
      const examId = await freshExam('PAT-0001')
      const pushed = socket.next(
        (message) => message.type === EXAM_RESULT_READY && message.examId === examId,
      )
      const outcome = await emitReport(dependencies, reportOf(examId))
      // "NOTIFICADO" COM NÚMERO. Ver o comentário em `notifications.ts`: o
      // servidor sabe em quantos sockets escreveu, e não sabe quem leu.
      expect(outcome.notifiedSubscribers).toBe(1)

      const message = await pushed
      expect(message).toEqual({
        type: EXAM_RESULT_READY,
        examId,
        patientId: 'PAT-0001',
        panelCode: 'PNL-0002',
        reportId: outcome.reportId,
        status: 'resulted',
      })
    } finally {
      await socket.close()
    }
  })

  it('does NOT reach a subscriber of another patient, proved without sleeping', async () => {
    const watcher = await subscribeToPatient(url, 'PAT-0002')
    try {
      // Um laudo do PAT-0001, que o observador do PAT-0002 não deve ver.
      const otherPatientsExam = await freshExam('PAT-0001')
      const leaked = await emitReport(dependencies, reportOf(otherPatientsExam))
      expect(leaked.notifiedSubscribers).toBe(0)

      // E AGORA A PROVA DE AUSÊNCIA: um laudo do PAT-0002, que ele DEVE ver.
      // Se o primeiro tivesse vazado, ele estaria na frente da fila e esta
      // asserção pegaria o exame errado. Nada é dormido.
      const ownExam = await freshExam('PAT-0002')
      const expected = watcher.next((message) => message.type === EXAM_RESULT_READY)
      const own = await emitReport(dependencies, reportOf(ownExam))
      expect(own.notifiedSubscribers).toBe(1)

      const message = await expected
      expect(message).toEqual({
        type: EXAM_RESULT_READY,
        examId: ownExam,
        patientId: 'PAT-0002',
        panelCode: 'PNL-0002',
        reportId: own.reportId,
        status: 'resulted',
      })
    } finally {
      await watcher.close()
    }
  })

  it('pushes nothing when the command is refused, and the next push is the next command', async () => {
    const socket = await subscribeToPatient(url, 'PAT-0001')
    try {
      const examId = await freshExam('PAT-0001')
      const first = socket.next((message) => message.type === EXAM_RESULT_READY)
      const emitted = await emitReport(dependencies, reportOf(examId))
      expect((await first).type).toBe(EXAM_RESULT_READY)

      // A SEGUNDA EMISSÃO É RECUSADA — "resultado pronto" acontece uma vez.
      await expect(emitReport(dependencies, reportOf(examId))).rejects.toThrow(ExamAlreadyReported)

      // A PROVA DE QUE A RECUSA NÃO EMPURROU NADA: o próximo fato é o do
      // PRÓXIMO exame. Se a recusa tivesse empurrado, a mensagem à frente da
      // fila seria a repetida.
      const nextExam = await freshExam('PAT-0001')
      const second = socket.next((message) => message.type === EXAM_RESULT_READY)
      await emitReport(dependencies, reportOf(nextExam))
      const message = await second
      expect(message).toMatchObject({ examId: nextExam })
      expect(message).not.toMatchObject({ reportId: emitted.reportId })
    } finally {
      await socket.close()
    }
  })

  it('stops writing to a socket that went away', async () => {
    const socket = await subscribeToPatient(url, 'PAT-0001')
    expect(hub.subscribersOf('PAT-0001')).toBe(1)
    await socket.close()
    // O `close` do servidor é um EVENTO, e esperar por ele é esperar por
    // evento: a asserção abaixo roda depois de o hub ter esquecido o sink.
    await waitUntilForgotten()
    const examId = await freshExam('PAT-0001')
    const outcome = await emitReport(dependencies, reportOf(examId))
    expect(outcome.notifiedSubscribers).toBe(0)
  })
})

/**
 * Espera o servidor processar o fechamento do socket.
 *
 * NÃO É UM `sleep`: o laço cede o controle ao event loop com `setImmediate` e
 * volta a perguntar. O que ele aguarda é um evento do servidor (`close`) ter
 * sido processado, e o teto existe para que uma falha tenha nome em vez de
 * pendurar o processo.
 */
async function waitUntilForgotten(): Promise<void> {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (hub.subscriberCount === 0) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error('the hub never forgot the socket that closed')
}
