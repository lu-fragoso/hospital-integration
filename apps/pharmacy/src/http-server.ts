// A SUPERFÍCIE REST DA FARMÁCIA.
//
// Ela é de LEITURA e de OPERAÇÃO. Os dois comandos — reservar e confirmar —
// não estão aqui: eles atravessam a fronteira por gRPC, que é a decisão da
// §7.1, e expor os mesmos comandos por um segundo transporte seria criar duas
// superfícies para a mesma operação. "Superfície de API divergindo entre
// transportes" é a quarta falha que este projeto já cometeu, e a forma de não
// cometê-la de novo é não ter a segunda superfície.
//
// `/dispensations` recebe IDENTIFICADORES DE PRESCRIÇÃO e não de paciente.
// Ver `queries.ts`: a Farmácia não tem o conceito de paciente, e essa ausência
// é o que torna o fan-out da §7.3 sequencial em vez de paralelo.
import type { Kysely } from 'kysely'
import type { JsonResponse, MessagingPump, Route } from '@hospital/messaging'
import { ContractViolation } from '@hospital/contracts'
import { translateFaultInjectionError, InjectedTransportFault } from '@hospital/saga'
import type { PharmacyDatabase } from './database.ts'
import { dispensationsFor, reservationOf, stockOf } from './queries.ts'
import {
  DispensationAlreadyCancelled,
  InsufficientStock,
  ReservationAlreadyConsumed,
  ReservationNotHeld,
  UnknownDispensation,
  UnknownMedication,
  UnknownReservation,
} from './errors.ts'

/** `?prescriptionIds=PRE-00003,PRE-00004` — lista separada por vírgula, vazia é vazia. */
export function idsFrom(raw: string | null): readonly string[] {
  if (raw === null) return []
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
}

export function translatePharmacyError(error: unknown): JsonResponse | null {
  if (
    error instanceof InsufficientStock ||
    error instanceof ReservationAlreadyConsumed ||
    error instanceof ReservationNotHeld ||
    error instanceof DispensationAlreadyCancelled
  ) {
    return { status: 409, body: { error: { name: error.name, message: error.message } } }
  }
  if (
    error instanceof UnknownMedication ||
    error instanceof UnknownReservation ||
    error instanceof UnknownDispensation
  ) {
    return { status: 404, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof InjectedTransportFault) {
    // 503 e não 500: é uma falha de TRANSPORTE, e quem chama precisa saber
    // que vale tentar de novo. Ver `packages/saga/failure.ts`.
    return { status: 503, body: { error: { name: error.name, message: error.message } } }
  }
  if (error instanceof ContractViolation) {
    return { status: 400, body: { error: { name: error.name, message: error.message } } }
  }
  return translateFaultInjectionError(error)
}

export function pharmacyRoutes(
  database: Kysely<PharmacyDatabase>,
  pump: MessagingPump<PharmacyDatabase>,
): readonly Route[] {
  return [
    {
      method: 'GET',
      path: '/health',
      handler: async () => ({ status: 200, body: { service: 'pharmacy', status: 'up' } }),
    },
    {
      method: 'GET',
      path: '/dispensations',
      handler: async (request) => ({
        status: 200,
        body: {
          dispensations: await dispensationsFor(
            database,
            idsFrom(request.query.get('prescriptionIds')),
          ),
        },
      }),
    },
    {
      method: 'GET',
      path: '/stock',
      handler: async (request) => ({
        status: 200,
        body: { items: await stockOf(database, idsFrom(request.query.get('medicationIds'))) },
      }),
    },
    {
      method: 'GET',
      path: '/reservations/:id',
      handler: async (request) => {
        const id = request.params['id'] ?? ''
        const reservation = await reservationOf(database, id)
        if (reservation === null) throw new UnknownReservation(id)
        return { status: 200, body: reservation }
      },
    },
    {
      // A ÚNICA coisa que move mensagem neste repositório, e ela é chamada.
      // Ver `packages/messaging/src/pump.ts`: nenhum temporizador, nenhum
      // `sleep`, um caminho só para o teste, o benchmark e o container.
      method: 'POST',
      path: '/internal/messaging/pump',
      handler: async () => ({ status: 200, body: await pump.run() }),
    },
  ]
}
