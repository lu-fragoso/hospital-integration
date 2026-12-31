// A SUPERFÍCIE REST DO LABORATÓRIO, na 4030.
//
// Quatro rotas e a de saúde: duas leituras RASAS — e é a primeira delas que o
// fan-out da §7.3 consome — e os dois comandos, pedir um exame e emitir o
// laudo dele.
//
// A VISÃO COMPOSTA NÃO ESTÁ AQUI: ela é do GraphQL, na 4032, e é essa a
// divisão que a §7.1 pede. OS COMANDOS NÃO ESTÃO NO GRAPHQL, pelo motivo
// simétrico: duas superfícies para a mesma operação é a quarta falha deste
// projeto, e a forma de não cometê-la é não ter a segunda superfície.
//
// `POST /internal/messaging/pump` EXISTE DESDE A FASE 4. A Fase 3 declarava a
// ausência dele como decisão — "este serviço não tem outbox nem inbox" —, e o
// outbox chegou com o consumidor que faltava. Aqui ele drena só o relay: o
// Laboratório publica e não consome. Ver `service.ts`.
import type { Kysely } from 'kysely'
import { ContractViolation, requireObject, requireString } from '@hospital/contracts'
import type { JsonResponse, MessagingPump, Route } from '@hospital/messaging'
import type { LaboratoryDatabase } from './database.ts'
import type { LaboratoryDependencies } from './dependencies.ts'
import {
  ExamAlreadyReported,
  MeasurementsDoNotMatchThePanel,
  MeasurementValueIsNotDecimal,
  UnknownExam,
} from './errors.ts'
import { requestExam, UnknownPanel, type RequestExamCommand } from './exam-request.ts'
import { examOf, examsOfPatient, ownerOfExam } from './queries.ts'
import {
  emitReport,
  type EmitReportCommand,
  type ReportedMeasurement,
} from './report-emission.ts'

export function translateLaboratoryError(error: unknown): JsonResponse | null {
  if (error instanceof ExamAlreadyReported) {
    return { status: 409, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof UnknownExam || error instanceof UnknownPanel) {
    return { status: 404, body: { error: { name: error.name, message: error.message } } }
  }
  if (
    error instanceof MeasurementsDoNotMatchThePanel ||
    error instanceof MeasurementValueIsNotDecimal ||
    error instanceof ContractViolation
  ) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  return null
}

/**
 * Lê o corpo do comando.
 *
 * Ele é validado AQUI e não dentro de `emitReport`: a função de comando recebe
 * um tipo, e quem transforma `unknown` em tipo é o limite de transporte. Sem
 * essa divisão, cada transporte novo traria a sua própria validação, e duas
 * validações da mesma coisa é como elas divergem.
 */
export function parseEmitReportBody(examId: string, raw: unknown): EmitReportCommand {
  const body = requireObject(raw, 'body')
  const rawMeasurements = body['measurements']
  if (!Array.isArray(rawMeasurements) || rawMeasurements.length === 0) {
    throw new ContractViolation('body.measurements must be a non-empty array')
  }
  const measurements: ReportedMeasurement[] = rawMeasurements.map((entry, index) => {
    const measurement = requireObject(entry, `body.measurements[${index}]`)
    return {
      analyteCode: requireString(
        measurement['analyteCode'],
        `body.measurements[${index}].analyteCode`,
      ),
      value: requireString(measurement['value'], `body.measurements[${index}].value`),
    }
  })
  return {
    examId,
    conclusion: requireString(body['conclusion'], 'body.conclusion'),
    signedBy: requireString(body['signedBy'], 'body.signedBy'),
    reportedOn: requireString(body['reportedOn'], 'body.reportedOn'),
    measurements,
  }
}

/** Lê o corpo do pedido de exame. Mesma divisão de `parseEmitReportBody`. */
export function parseRequestExamBody(raw: unknown): RequestExamCommand {
  const body = requireObject(raw, 'body')
  return {
    patientId: requireString(body['patientId'], 'body.patientId'),
    panelCode: requireString(body['panelCode'], 'body.panelCode'),
    requestedOn: requireString(body['requestedOn'], 'body.requestedOn'),
  }
}

export function laboratoryRoutes(
  database: Kysely<LaboratoryDatabase>,
  dependencies: LaboratoryDependencies,
  pump: MessagingPump<LaboratoryDatabase>,
): readonly Route[] {
  return [
    {
      method: 'GET',
      path: '/health',
      handler: async () => ({ status: 200, body: { service: 'laboratory', status: 'up' } }),
    },
    {
      // A ROTA QUE O FAN-OUT CHAMA. Ela aceita um identificador de PACIENTE,
      // e é por isso que a terceira chamada do fan-out não espera a primeira.
      method: 'GET',
      path: '/patients/:id/exams',
      handler: async (request) => ({
        status: 200,
        body: { exams: await examsOfPatient(database, request.params['id'] ?? '') },
      }),
    },
    {
      method: 'GET',
      path: '/exams/:id',
      handler: async (request) => {
        const id = request.params['id'] ?? ''
        const exam = await examOf(database, id)
        if (exam === null) throw new UnknownExam(id)
        return { status: 200, body: exam }
      },
    },
    {
      // A ROTA DE POSSE — ela existe para o GATEWAY e para mais ninguém.
      //
      // Autorizar `GET /exams/:id` por RECURSO exige saber de quem o exame é,
      // e o gateway não enxerga este schema: ele conecta como `gateway_app`,
      // que tem `USAGE` em `audit` e em mais nada. Esta rota é o preço que a
      // §7.4 cobra da camada de autorização — uma chamada a mais, declarada.
      //
      // Ela fica sob `/internal/`, como o `pump` e o plano de falha, e NÃO é
      // exposta pelo gateway: os serviços não publicam porta ao host no perfil
      // padrão, então ela só é alcançável de dentro da rede.
      //
      // ELA DEVOLVE O MÍNIMO — o paciente, nunca o exame. Devolver o recurso
      // seria a leitura acontecendo antes da autorização, que é precisamente o
      // que ela existe para evitar.
      method: 'GET',
      path: '/internal/ownership/exams/:id',
      handler: async (request) => {
        const id = request.params['id'] ?? ''
        const patientId = await ownerOfExam(database, id)
        if (patientId === null) throw new UnknownExam(id)
        return { status: 200, body: { resource: 'exam', id, patientId } }
      },
    },
    {
      // O PRIMEIRO COMANDO. Um exame pedido para um paciente, `collected`.
      method: 'POST',
      path: '/exams',
      handler: async (request) => ({
        status: 201,
        body: await requestExam(dependencies, parseRequestExamBody(request.body)),
      }),
    },
    {
      // O SEGUNDO COMANDO. `POST /exams/:id/report` — e a resposta diz em quantos
      // sockets o fato foi escrito, porque "notificado" sem número é uma
      // palavra.
      method: 'POST',
      path: '/exams/:id/report',
      handler: async (request) => ({
        status: 201,
        body: await emitReport(
          dependencies,
          parseEmitReportBody(request.params['id'] ?? '', request.body),
        ),
      }),
    },
    {
      // O MESMO CAMINHO DOS OUTROS DOIS SERVIÇOS, e por isso o mesmo nome. A
      // diferença está em `service.ts`: aqui o pump não tem consumidor, então
      // `handled` sai sempre vazio e `published` é o que o relay mandou.
      method: 'POST',
      path: '/internal/messaging/pump',
      handler: async () => ({ status: 200, body: await pump.run() }),
    },
  ]
}
