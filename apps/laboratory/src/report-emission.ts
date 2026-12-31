// O COMANDO DO LABORATÓRIO: emitir o laudo de um exame.
//
// É o único caminho de escrita deste serviço, e é o que faz "resultado pronto"
// acontecer. Ele entra por REST (`POST /exams/:id/report`) e **não** existe no
// GraphQL: expor a mesma operação por dois transportes é a quarta falha que
// este projeto já cometeu, e a forma de não cometê-la de novo é não ter a
// segunda superfície.
//
// ───────────────────────────────────────────────────────────────────────────
// A NOTIFICAÇÃO SAI DEPOIS DO COMMIT, E A ORDEM É A DECISÃO.
//
// Empurrar de dentro da transação faria um `ROLLBACK` deixar clientes
// avisados de um laudo que não existe — e nenhum deles teria como descobrir.
// Depois do commit, a janela que sobra é a oposta: o processo morrer entre o
// commit e o empurrão, e um cliente não receber um laudo que existe. Essa
// janela é FECHÁVEL (é para isso que serve o outbox que os outros dois
// serviços têm) e está **declarada e não fechada**: o cliente que reconectar
// relê o estado por `GET /exams`, e um empurrão perdido custa uma leitura, não
// um dado errado. A janela inversa custaria um dado errado.
//
// ───────────────────────────────────────────────────────────────────────────
// O INSTANTE VEM DO `Clock` INJETADO, O DIA VEM DO PEDIDO.
//
// `recorded_at` é carimbo de sistema e sai do relógio; `reported_on` é fato
// clínico — o dia em que o laudo foi assinado — e vem de quem chama, como
// `issued_on` da prescrição. Nenhuma coluna de domínio tem `DEFAULT now()`
// neste repositório.
import type { Kysely, Transaction } from 'kysely'
import { appendToOutbox, isoUtc, type Clock, type IdFactory } from '@hospital/messaging'
import { EXAM_RESULT_READY, parseExamReported, type ExamResultReady } from '@hospital/contracts'
import type { LaboratoryDatabase } from './database.ts'
import {
  ExamAlreadyReported,
  MeasurementsDoNotMatchThePanel,
  MeasurementValueIsNotDecimal,
  UnknownExam,
} from './errors.ts'
import { PAYLOAD_VERSION } from './exam-request.ts'
import type { ResultNotificationHub } from './notifications.ts'

export interface ReportedMeasurement {
  readonly analyteCode: string
  /** Decimal em TEXTO, como o banco guarda. Ver `database.ts`. */
  readonly value: string
}

export interface EmitReportCommand {
  readonly examId: string
  readonly conclusion: string
  readonly signedBy: string
  /** Dia de calendário, `YYYY-MM-DD`. */
  readonly reportedOn: string
  readonly measurements: readonly ReportedMeasurement[]
}

export interface EmitReportOutcome {
  readonly reportId: string
  readonly examId: string
  readonly patientId: string
  readonly panelCode: string
  readonly status: 'resulted'
  /**
   * Em quantos sockets o fato foi ESCRITO.
   *
   * Não "quantos leram". Um servidor não sabe isso, e dizer que sabe seria a
   * mesma afirmação vazia que o ADR-002 recusa em "prescritor notificado".
   */
  readonly notifiedSubscribers: number
}

export interface ReportEmissionDependencies {
  readonly database: Kysely<LaboratoryDatabase>
  readonly clock: Clock
  readonly reportIds: IdFactory
  readonly eventIds: IdFactory
  readonly hub: ResultNotificationHub
}

const DECIMAL = /^-?\d+(\.\d+)?$/
const CALENDAR_DAY = /^\d{4}-\d{2}-\d{2}$/

export async function emitReport(
  dependencies: ReportEmissionDependencies,
  command: EmitReportCommand,
): Promise<EmitReportOutcome> {
  if (!CALENDAR_DAY.test(command.reportedOn)) {
    throw new MeasurementValueIsNotDecimal('reportedOn', command.reportedOn)
  }
  for (const measurement of command.measurements) {
    if (!DECIMAL.test(measurement.value)) {
      throw new MeasurementValueIsNotDecimal(measurement.analyteCode, measurement.value)
    }
  }

  const written = await dependencies.database
    .transaction()
    .execute(async (transaction) => write(transaction, dependencies, command))

  // DEPOIS DO COMMIT. Ver o comentário do topo.
  const event: ExamResultReady = {
    type: EXAM_RESULT_READY,
    examId: written.examId,
    patientId: written.patientId,
    panelCode: written.panelCode,
    reportId: written.reportId,
    status: 'resulted',
  }
  return { ...written, status: 'resulted', notifiedSubscribers: dependencies.hub.publish(event) }
}

interface WrittenReport {
  readonly reportId: string
  readonly examId: string
  readonly patientId: string
  readonly panelCode: string
}

async function write(
  transaction: Transaction<LaboratoryDatabase>,
  dependencies: ReportEmissionDependencies,
  command: EmitReportCommand,
): Promise<WrittenReport> {
  // `FOR UPDATE` no exame: duas emissões simultâneas do mesmo laudo serializam
  // aqui em vez de colidirem na restrição `UNIQUE` — e quem perde recebe
  // `ExamAlreadyReported`, que é a recusa de regra, em vez de um erro de
  // restrição que o chamador teria de decodificar.
  const exam = await transaction
    .selectFrom('exams')
    .select(['id', 'patient_id', 'panel_code', 'status'])
    .where('id', '=', command.examId)
    .forUpdate()
    .executeTakeFirst()
  if (exam === undefined) throw new UnknownExam(command.examId)

  const existing = await transaction
    .selectFrom('reports')
    .select(['id'])
    .where('exam_id', '=', command.examId)
    .executeTakeFirst()
  if (existing !== undefined) throw new ExamAlreadyReported(command.examId, existing.id)

  const analytes = await transaction
    .selectFrom('analytes')
    .select(['code'])
    .where('panel_code', '=', exam.panel_code)
    .orderBy('analytes.code')
    .execute()

  const expected = analytes.map((analyte) => analyte.code)
  const given = [...command.measurements.map((measurement) => measurement.analyteCode)].sort()
  if (expected.length !== given.length || expected.some((code, index) => code !== given[index])) {
    throw new MeasurementsDoNotMatchThePanel(command.examId, expected, given)
  }

  const reportId = await dependencies.reportIds.next(transaction)
  const recordedAt = isoUtc(dependencies.clock.now())

  await transaction
    .insertInto('reports')
    .values({
      id: reportId,
      exam_id: command.examId,
      conclusion: command.conclusion,
      signed_by: command.signedBy,
      reported_on: command.reportedOn,
      recorded_at: recordedAt,
    })
    .execute()

  await transaction
    .insertInto('measurements')
    .values(
      // A ORDEM DA INSERÇÃO É A ORDEM DO PEDIDO ORDENADA POR ANALITO, para que
      // duas execuções do mesmo comando gravem as mesmas linhas na mesma
      // ordem. A leitura reordena por `position` de qualquer forma; isto é
      // sobre o banco, não sobre a resposta.
      [...command.measurements]
        .sort((one, other) => one.analyteCode.localeCompare(other.analyteCode))
        .map((measurement) => ({
          report_id: reportId,
          analyte_code: measurement.analyteCode,
          value: measurement.value,
        })),
    )
    .execute()

  await transaction
    .updateTable('exams')
    .set({ status: 'resulted' })
    .where('id', '=', command.examId)
    .execute()

  // O FATO, NA MESMA TRANSAÇÃO DO EFEITO — e ele é o OUTRO lado da janela que
  // o comentário do topo declara aberta.
  //
  // O empurrão por WebSocket sai DEPOIS do commit e pode se perder; o fato que
  // o modelo de leitura consome NÃO pode, e é por isso que ele entra no
  // outbox, aqui dentro. Os dois descrevem o mesmo laudo e têm garantias
  // diferentes de propósito: um cliente que perde o empurrão relê por
  // `GET /exams`; uma projeção que perdesse o evento ficaria errada para
  // sempre.
  const envelope = {
    eventId: await dependencies.eventIds.next(transaction),
    eventType: 'exam.reported' as const,
    correlationId: exam.id,
    occurredAt: recordedAt,
    payloadVersion: PAYLOAD_VERSION,
    payload: {
      examId: exam.id,
      patientId: exam.patient_id,
      reportId,
      reportedOn: command.reportedOn,
    },
  }
  parseExamReported(envelope)
  await appendToOutbox(transaction, envelope)

  return {
    reportId,
    examId: exam.id,
    patientId: exam.patient_id,
    panelCode: exam.panel_code,
  }
}
