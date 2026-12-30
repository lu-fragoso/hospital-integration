// A SUPERFÍCIE DO MEDIADOR.
//
// Uma rota de negócio — "conduza esta prescrição" — e duas operacionais. Ele
// não expõe recurso nenhum: não há `GET /prescriptions` aqui, porque a
// prescrição é do Prontuário e consultá-la pelo mediador criaria uma segunda
// leitura da mesma coisa.
//
// A RESPOSTA DEVOLVE O LOG DE SAGA INTEIRO, e é por isso que ela é a melhor
// evidência que esta fase produz: numa execução orquestrada, UMA resposta
// contém todos os passos, todas as tentativas e o desfecho. A coreografia não
// tem onde devolver isso, porque não há quem saiba que a saga acabou — e é
// exatamente essa diferença que `benchmark/saga-debuggability/` vai contar.
import {
  requireNonNegativeInteger,
  requireObject,
  requireString,
  ContractViolation,
} from '@hospital/contracts'
import type { JsonResponse, MessagingPump, Route } from '@hospital/messaging'
import {
  translateFaultInjectionError,
  MissingSagaContext,
  StepNotOwnedByThisService,
  StepRefused,
  UnknownSagaVariant,
  type PrescriptionLineRequest,
  type PrescriptionRequest,
} from '@hospital/saga'
import type { SagaMediator } from '@hospital/saga/orchestration'
import type { OrchestrationDatabase } from './database.ts'
import { EhrCommandUnavailable } from './remote-ports.ts'

export function translateOrchestratorError(error: unknown): JsonResponse | null {
  if (error instanceof ContractViolation || error instanceof MissingSagaContext) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof UnknownSagaVariant || error instanceof StepNotOwnedByThisService) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof StepRefused) {
    return { status: 409, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof EhrCommandUnavailable) {
    return { status: 503, body: { error: { name: error.name, message: error.message } } }
  }
  return translateFaultInjectionError(error)
}

/** O mesmo corpo que `POST /prescriptions` do Prontuário aceita, menos o `sagaId`. */
export function parsePrescriptionRequest(raw: unknown): PrescriptionRequest {
  const body = requireObject(raw, 'body')
  const rawLines = body['lines']
  if (!Array.isArray(rawLines) || rawLines.length === 0) {
    throw new ContractViolation('body.lines must be a non-empty array')
  }
  const lines: PrescriptionLineRequest[] = rawLines.map((entry, index) => {
    const line = requireObject(entry, `body.lines[${index}]`)
    const dosage = requireObject(line['dosage'], `body.lines[${index}].dosage`)
    const quantity = requireNonNegativeInteger(line['quantity'], `body.lines[${index}].quantity`)
    if (quantity === 0) {
      throw new ContractViolation(`body.lines[${index}].quantity must be greater than zero`)
    }
    const reason = line['substitutionRefusalReason']
    return {
      medicationId: requireString(line['medicationId'], `body.lines[${index}].medicationId`),
      dosage: {
        amount: Number(dosage['amount']),
        unit: String(dosage['unit'] ?? ''),
        frequencyPerDay: Number(dosage['frequencyPerDay']),
        durationDays: Number(dosage['durationDays']),
      },
      quantity,
      substitutionRefusalReason:
        reason === undefined || reason === null
          ? null
          : requireString(reason, `body.lines[${index}].substitutionRefusalReason`),
    }
  })
  return {
    patientId: requireString(body['patientId'], 'body.patientId'),
    prescriberCrm: requireString(body['prescriberCrm'], 'body.prescriberCrm'),
    issuedOn: requireString(body['issuedOn'], 'body.issuedOn'),
    lines,
  }
}

export interface OrchestratorRouteDependencies {
  readonly mediator: SagaMediator<OrchestrationDatabase>
  readonly pump: MessagingPump<OrchestrationDatabase>
}

export function orchestratorRoutes(
  dependencies: OrchestratorRouteDependencies,
): readonly Route[] {
  return [
    {
      method: 'GET',
      path: '/health',
      handler: async () => ({ status: 200, body: { service: 'orchestrator', status: 'up' } }),
    },
    {
      // A SAGA INTEIRA ACONTECE DENTRO DESTA REQUISIÇÃO, e isso é a
      // orquestração sendo o que ela é: um mediador chamando os serviços em
      // ordem e esperando cada resposta. A coreografia é o contrário — a
      // emissão responde `pending` e o resto acontece quando as mensagens se
      // movem. A diferença aparece aqui, na forma da resposta, antes de
      // aparecer em qualquer medição.
      method: 'POST',
      path: '/sagas/prescriptions',
      handler: async (request) => {
        const report = await dependencies.mediator.start(parsePrescriptionRequest(request.body))
        return { status: report.conclusion === 'fulfilled' ? 201 : 200, body: report }
      },
    },
    {
      // O relay do mediador. Ele publica UMA coisa só: o registro
      // `saga.compensation.failed` que vai para a dead-letter exchange.
      method: 'POST',
      path: '/internal/messaging/pump',
      handler: async () => ({ status: 200, body: await dependencies.pump.run() }),
    },
  ]
}
