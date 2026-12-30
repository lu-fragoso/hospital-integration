// O LADO DE LEITURA DO PRONTUÁRIO — e a METADE do histórico do paciente que
// ele consegue responder sozinho.
//
// `prescriptionsOf` devolve as prescrições de um paciente com os itens e o
// ESTADO delas. O que ele NÃO devolve é a dispensação: ela é fato da Farmácia,
// vive noutro schema, sob outro role, e `ehr_app` não enxerga nem o schema. É
// o custo da §7.3 na sua forma mais direta, e é por isso que o histórico
// completo precisa de uma segunda chamada — a um serviço que não sabe o que é
// um paciente.
//
// `scripts/denied-join.ts` mostra o que aconteceria se alguém tentasse
// resolver isso com um `JOIN`: o Postgres recusa com `42501`.
import type { Kysely } from 'kysely'
import { isoUtc, type Clock, type IdFactory } from '@hospital/messaging'
import { decimal, type EhrDatabase } from './database.ts'
import { UnknownPatient, UnknownPrescription } from './errors.ts'

export interface PatientView {
  readonly patientId: string
  readonly name: string
  readonly healthPlanId: string
  readonly allergies: readonly string[]
}

export async function patientOf(
  database: Kysely<EhrDatabase>,
  patientId: string,
): Promise<PatientView> {
  const row = await database
    .selectFrom('patients')
    .select(['id', 'full_name', 'health_plan_id'])
    .where('id', '=', patientId)
    .executeTakeFirst()
  if (row === undefined) throw new UnknownPatient(patientId)
  const allergies = await database
    .selectFrom('patient_allergies')
    .select('active_ingredient')
    .where('patient_id', '=', patientId)
    .orderBy('active_ingredient')
    .execute()
  return {
    patientId: row.id,
    name: row.full_name,
    healthPlanId: row.health_plan_id,
    allergies: allergies.map((allergy) => allergy.active_ingredient),
  }
}

export interface PrescriptionItemView {
  readonly medicationId: string
  readonly activeIngredient: string
  readonly quantity: number
  readonly dosage: {
    readonly amount: number
    readonly unit: string
    readonly frequencyPerDay: number
    readonly durationDays: number
  }
}

export interface PrescriptionView {
  readonly prescriptionId: string
  readonly patientId: string
  readonly prescriberCrm: string
  readonly issuedOn: string
  readonly status: 'pending' | 'fulfilled' | 'unfulfilled'
  readonly sagaId: string
  /** Vem da Farmácia, por evento. `null` enquanto a dispensação não voltou. */
  readonly dispensationId: string | null
  readonly items: readonly PrescriptionItemView[]
}

/**
 * As prescrições de um paciente, com os itens, em UMA consulta de cabeçalhos e
 * uma de itens.
 *
 * Duas consultas e não uma por prescrição: o N+1 que o `api-styles-lab` mediu
 * no GraphQL (51 chamadas para listar 50 exames) é o mesmo defeito, e ele é
 * tão fácil de cometer aqui quanto lá.
 *
 * A ORDEM É EXPLÍCITA nas duas. Sem `ORDER BY`, o Postgres pode devolver as
 * linhas em ordens diferentes entre duas execuções, e o `results.json` do
 * benchmark da §7.3 — guardado por `git diff --exit-code` no CI — deixaria de
 * regenerar idêntico.
 */
export async function prescriptionsOf(
  database: Kysely<EhrDatabase>,
  patientId: string,
): Promise<readonly PrescriptionView[]> {
  const heads = await database
    .selectFrom('prescriptions')
    .select([
      'id',
      'patient_id',
      'prescriber_crm',
      'issued_on',
      'status',
      'saga_id',
      'dispensation_id',
    ])
    .where('patient_id', '=', patientId)
    .orderBy('id')
    .execute()
  if (heads.length === 0) return []

  const itemRows = await database
    .selectFrom('prescription_items')
    .select([
      'prescription_id',
      'line_number',
      'medication_id',
      'active_ingredient',
      'quantity',
      'dose_amount',
      'dose_unit',
      'frequency_per_day',
      'duration_days',
    ])
    .where(
      'prescription_id',
      'in',
      heads.map((head) => head.id),
    )
    .orderBy('prescription_id')
    .orderBy('line_number')
    .execute()

  const itemsByPrescription = new Map<string, PrescriptionItemView[]>()
  for (const row of itemRows) {
    const items = itemsByPrescription.get(row.prescription_id) ?? []
    items.push({
      medicationId: row.medication_id,
      activeIngredient: row.active_ingredient,
      quantity: row.quantity,
      dosage: {
        amount: decimal(row.dose_amount),
        unit: row.dose_unit,
        frequencyPerDay: row.frequency_per_day,
        durationDays: row.duration_days,
      },
    })
    itemsByPrescription.set(row.prescription_id, items)
  }

  return heads.map((head) => ({
    prescriptionId: head.id,
    patientId: head.patient_id,
    prescriberCrm: head.prescriber_crm,
    issuedOn: head.issued_on,
    status: head.status,
    sagaId: head.saga_id,
    dispensationId: head.dispensation_id,
    items: itemsByPrescription.get(head.id) ?? [],
  }))
}

export async function prescriptionOf(
  database: Kysely<EhrDatabase>,
  prescriptionId: string,
): Promise<PrescriptionView> {
  const head = await database
    .selectFrom('prescriptions')
    .select('patient_id')
    .where('id', '=', prescriptionId)
    .executeTakeFirst()
  if (head === undefined) throw new UnknownPrescription(prescriptionId)
  const found = (await prescriptionsOf(database, head.patient_id)).find(
    (prescription) => prescription.prescriptionId === prescriptionId,
  )
  if (found === undefined) throw new UnknownPrescription(prescriptionId)
  return found
}

export interface RegisterPatientCommand {
  readonly name: string
  readonly healthPlanId: string
  readonly allergies: readonly string[]
}

/**
 * O cadastro de paciente da §7.1 — o fluxo REST, e a decisão de transporte
 * está em `docs/traceability.json` como CONVENÇÃO: recurso identificável por
 * URL, CRUD puro, previsibilidade para quem integrar depois. Nenhuma medição
 * sustenta essa linha, e ela não finge que sustenta.
 */
export async function registerPatient(
  database: Kysely<EhrDatabase>,
  patientIds: IdFactory,
  clock: Clock,
  command: RegisterPatientCommand,
): Promise<PatientView> {
  const name = command.name.trim()
  if (name.length === 0) throw new Error('a patient without a name is not a registration')
  return database.transaction().execute(async (transaction) => {
    const patientId = await patientIds.next(transaction)
    await transaction
      .insertInto('patients')
      .values({
        id: patientId,
        full_name: name,
        health_plan_id: command.healthPlanId,
        recorded_at: isoUtc(clock.now()),
      })
      .execute()
    for (const ingredient of [...new Set(command.allergies)].sort()) {
      await transaction
        .insertInto('patient_allergies')
        .values({ patient_id: patientId, active_ingredient: ingredient })
        .execute()
    }
    return {
      patientId,
      name,
      healthPlanId: command.healthPlanId,
      allergies: [...new Set(command.allergies)].sort(),
    }
  })
}

/**
 * DE QUEM É ESTA PRESCRIÇÃO — a pergunta que o GATEWAY faz, e só ele.
 *
 * Ela existe porque autorizar por RECURSO exige saber de quem o recurso é, e o
 * gateway não enxerga o schema `ehr`: ele conecta como `gateway_app`, que tem
 * `USAGE` em `audit` e em mais nada (migration 014). O preço da §7.4 na camada
 * de autorização é esta chamada a mais, e ela está declarada em
 * `apps/gateway/src/ownership.ts`.
 *
 * ELA DEVOLVE O MÍNIMO: o identificador do paciente, e nada do conteúdo da
 * prescrição. É o que a decisão precisa e é tudo o que ela precisa — uma rota
 * de posse que devolvesse o recurso inteiro seria a leitura acontecendo ANTES
 * da autorização, que é exatamente o que ela existe para evitar.
 */
export async function ownerOfPrescription(
  database: Kysely<EhrDatabase>,
  prescriptionId: string,
): Promise<string | null> {
  const head = await database
    .selectFrom('prescriptions')
    .select('patient_id')
    .where('id', '=', prescriptionId)
    .executeTakeFirst()
  return head?.patient_id ?? null
}
