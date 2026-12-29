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
import type { EhrDatabase } from './database.ts'
import {
  ForwardPathStopped,
  MedicationNotInCatalogue,
  UnknownPatient,
  UnknownPractitioner,
  UnknownPrescription,
} from './errors.ts'
import {
  issuePrescription,
  type IssueDependencies,
  type IssuePrescriptionCommand,
  type PrescriptionLineRequest,
} from './issue-prescription.ts'
import { patientOf, prescriptionOf, prescriptionsOf, registerPatient } from './queries.ts'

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
  if (error instanceof ForwardPathStopped) {
    return { status: 502, body: { error: { name: error.name, message: error.message } } }
  }
  return null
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
  return {
    patientId: requireString(body['patientId'], 'body.patientId'),
    prescriberCrm: requireString(body['prescriberCrm'], 'body.prescriberCrm'),
    issuedOn: requireString(body['issuedOn'], 'body.issuedOn'),
    lines,
  }
}

export interface EhrRouteDependencies {
  readonly database: Kysely<EhrDatabase>
  readonly issue: IssueDependencies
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
      method: 'POST',
      path: '/internal/messaging/pump',
      handler: async () => ({ status: 200, body: await dependencies.pump.run() }),
    },
  ]
}
