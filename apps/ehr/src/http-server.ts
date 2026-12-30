// A SUPERFÍCIE REST DO PRONTUÁRIO.
//
// O cadastro e a sincronização de paciente são REST por CONVENÇÃO — recurso
// identificável por URL, CRUD puro, previsibilidade para quem integrar depois.
// `docs/traceability.json` registra isso com `status: "convention"`, e o
// guarda recusa qualquer menção a medição na linha do README: não há medição
// que sustente esta escolha, e fingir que há é a falha de prosa que este
// projeto já cometeu duas vezes.
//
// `POST /prescriptions` RESPONDE `pending`, não `fulfilled`. A dispensação
// acontece depois, pelo caminho para a frente, e a resposta não espera por
// ela. Isso é visível de propósito: é a consistência eventual aparecendo na
// primeira fase em que ela existe, e é o que torna honesta a coluna que a Fase
// 4 vai publicar.
import type { Kysely } from 'kysely'
import {
  ContractViolation,
  requireNonNegativeInteger,
  requireObject,
  requireString,
} from '@hospital/contracts'
import { InvariantViolation, PrescriptionRejected } from '@hospital/domain'
import type { Clock, IdFactory, JsonResponse, MessagingPump, Route } from '@hospital/messaging'
import {
  translateFaultInjectionError,
  InjectedTransportFault,
  StepNotOwnedByThisService,
  StepRefused,
  type StepName,
} from '@hospital/saga'
import type { EhrDatabase } from './database.ts'
import {
  MedicationNotInCatalogue,
  PrescriptionNotPending,
  UnknownPatient,
  UnknownPractitioner,
  UnknownPrescription,
} from './errors.ts'
import {
  markPrescriptionFulfilled,
  markPrescriptionUnfulfilled,
  type OutcomeDependencies,
} from './fulfilment-commands.ts'
import {
  issuePrescription,
  type IssueDependencies,
  type IssuePrescriptionCommand,
  type PrescriptionLineRequest,
} from './issue-prescription.ts'
import {
  ownerOfPrescription,
  patientOf,
  prescriptionOf,
  prescriptionsOf,
  registerPatient,
} from './queries.ts'

export function translateEhrError(error: unknown): JsonResponse | null {
  if (
    error instanceof UnknownPatient ||
    error instanceof UnknownPractitioner ||
    error instanceof UnknownPrescription
  ) {
    return { status: 404, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof PrescriptionRejected) {
    // 422 e não 400: o pedido está bem formado, e foi o DOMÍNIO que o recusou.
    // O código da recusa viaja junto, porque um cliente precisa distinguir
    // "alergia" de "dose acima do limite" sem ler a frase.
    return {
      status: 422,
      body: { error: { name: error.name, code: error.code, message: error.message } },
    }
  }
  if (error instanceof MedicationNotInCatalogue) {
    return { status: 422, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof InvariantViolation || error instanceof ContractViolation) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof PrescriptionNotPending) {
    return { status: 409, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof StepRefused || error instanceof StepNotOwnedByThisService) {
    return { status: 409, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof InjectedTransportFault) {
    // 503 e não 500: é falha de TRANSPORTE, e quem chama precisa saber que
    // vale tentar de novo. Ver `packages/saga/failure.ts`.
    return { status: 503, body: { error: { name: error.name, message: error.message } } }
  }
  return translateFaultInjectionError(error)
}

/**
 * AS ROTAS QUE EXECUTAM PASSO DE SAGA, e qual passo cada uma executa.
 *
 * O mapa mora AO LADO das rotas, e não dentro do injetor de falha: o injetor é
 * genérico e não deve conhecer a superfície REST do Prontuário. Uma rota nova
 * que executasse passo e não entrasse aqui ficaria fora do alcance da injeção
 * — e `fault-injection.spec.ts` assere que as três estão cobertas.
 */
export const SAGA_STEP_ROUTES: Readonly<Record<string, StepName>> = {
  'POST /prescriptions': 'CreatePrescription',
  'POST /prescriptions/:id/fulfilment': 'MarkPrescriptionFulfilled',
  'POST /prescriptions/:id/unfulfilment': 'MarkPrescriptionUnfulfilled',
}

export function stepOfEhrRoute(route: { method: string; path: string }): StepName | null {
  return SAGA_STEP_ROUTES[`${route.method} ${route.path}`] ?? null
}

/**
 * A leitura do corpo. Explícita, campo a campo, em vez de confiar no tipo.
 *
 * A borda recebe JSON: `{"lines":[{}]}` chega como `undefined` por baixo de um
 * tipo que promete um objeto, e sem isto a desestruturação lançaria
 * `TypeError` — um pedido malformado viraria 500 em vez de 400. É a mesma
 * razão pela qual `Dosage.of` tem guarda de forma antes do guarda de valor.
 */
export function parseIssueCommand(raw: unknown): IssuePrescriptionCommand {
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
  const sagaId = body['sagaId']
  return {
    patientId: requireString(body['patientId'], 'body.patientId'),
    prescriberCrm: requireString(body['prescriberCrm'], 'body.prescriberCrm'),
    issuedOn: requireString(body['issuedOn'], 'body.issuedOn'),
    lines,
    // Presente só quando quem emite é o mediador. Ver `issue-prescription.ts`.
    ...(sagaId === undefined || sagaId === null
      ? {}
      : { sagaId: requireString(sagaId, 'body.sagaId') }),
  }
}

export interface EhrRouteDependencies {
  readonly database: Kysely<EhrDatabase>
  readonly issue: IssueDependencies
  readonly outcomes: OutcomeDependencies
  readonly patientIds: IdFactory
  readonly clock: Clock
  readonly pump: MessagingPump<EhrDatabase>
}

export function ehrRoutes(dependencies: EhrRouteDependencies): readonly Route[] {
  const { database } = dependencies
  return [
    {
      method: 'GET',
      path: '/health',
      handler: async () => ({ status: 200, body: { service: 'ehr', status: 'up' } }),
    },
    {
      method: 'POST',
      path: '/patients',
      handler: async (request) => {
        const body = requireObject(request.body, 'body')
        const allergies = body['allergies']
        return {
          status: 201,
          body: await registerPatient(database, dependencies.patientIds, dependencies.clock, {
            name: requireString(body['name'], 'body.name'),
            healthPlanId: requireString(body['healthPlanId'], 'body.healthPlanId'),
            allergies: Array.isArray(allergies)
              ? allergies.map((entry, index) =>
                  requireString(entry, `body.allergies[${index}]`),
                )
              : [],
          }),
        }
      },
    },
    {
      method: 'GET',
      path: '/patients/:id',
      handler: async (request) => ({
        status: 200,
        body: await patientOf(database, request.params['id'] ?? ''),
      }),
    },
    {
      // A METADE DO PRONTUÁRIO do histórico do paciente. A outra metade está
      // na Farmácia, e não existe consulta que junte as duas — ver
      // `benchmark/patient-history/`.
      method: 'GET',
      path: '/patients/:id/prescriptions',
      handler: async (request) => ({
        status: 200,
        body: { prescriptions: await prescriptionsOf(database, request.params['id'] ?? '') },
      }),
    },
    {
      method: 'POST',
      path: '/prescriptions',
      handler: async (request) => ({
        status: 201,
        body: await issuePrescription(dependencies.issue, parseIssueCommand(request.body)),
      }),
    },
    {
      method: 'GET',
      path: '/prescriptions/:id',
      handler: async (request) => ({
        status: 200,
        body: await prescriptionOf(database, request.params['id'] ?? ''),
      }),
    },
    {
      // A ROTA DE POSSE — ela existe para o GATEWAY e para mais ninguém. O
      // motivo, o custo e o gatilho estão em `apps/gateway/src/ownership.ts`
      // e na migration 014. Ela devolve o paciente e NADA da prescrição.
      method: 'GET',
      path: '/internal/ownership/prescriptions/:id',
      handler: async (request) => {
        const id = request.params['id'] ?? ''
        const patientId = await ownerOfPrescription(database, id)
        if (patientId === null) throw new UnknownPrescription(id)
        return { status: 200, body: { resource: 'prescription', id, patientId } }
      },
    },
    {
      // S4, COMO COMANDO. É por aqui que o mediador marca a receita atendida;
      // na coreografia o MESMO passo chama a mesma função por dentro, pela
      // porta local. Uma segunda implementação aqui seria a quarta falha deste
      // projeto — superfície divergindo entre transportes — na pior versão.
      method: 'POST',
      path: '/prescriptions/:id/fulfilment',
      handler: async (request) => {
        const body = requireObject(request.body, 'body')
        return {
          status: 200,
          body: await markPrescriptionFulfilled(dependencies.outcomes, {
            sagaId: requireString(body['sagaId'], 'body.sagaId'),
            prescriptionId: request.params['id'] ?? '',
            dispensationId: requireString(body['dispensationId'], 'body.dispensationId'),
          }),
        }
      },
    },
    {
      // C1, COMO COMANDO. Idem.
      method: 'POST',
      path: '/prescriptions/:id/unfulfilment',
      handler: async (request) => {
        const body = requireObject(request.body, 'body')
        return {
          status: 200,
          body: await markPrescriptionUnfulfilled(dependencies.outcomes, {
            sagaId: requireString(body['sagaId'], 'body.sagaId'),
            prescriptionId: request.params['id'] ?? '',
            reason: requireString(body['reason'], 'body.reason'),
          }),
        }
      },
    },
    {
      method: 'POST',
      path: '/internal/messaging/pump',
      handler: async () => ({ status: 200, body: await dependencies.pump.run() }),
    },
  ]
}
