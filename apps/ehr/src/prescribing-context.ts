// COMO O CONTEXTO DE PRESCRIÇÃO É MONTADO A PARTIR DO SCHEMA `ehr`.
//
// O agregado `Prescription` é PORTADO do `clean-vs-ddd` e conferido byte a
// byte contra o SHA pinado — ver `scripts/domain-origin.ts`. Então ele não
// sabe o que é uma tabela, e não pode saber: este arquivo é a tradução entre o
// que o banco guarda e o que `PrescribingContext.of` exige.
//
// O QUE A TRADUÇÃO CARREGA, e cada peça existe porque uma invariante da §6.1
// precisa dela:
//
//   paciente + alergias     -> R1
//   catálogo de interações  -> R2
//   limites do medicamento  -> R3 e R5
//   prescritor + licença    -> R4
//   política de 2º prescritor -> R7
//   formulário do plano     -> R8 e R9
//
// Faltando qualquer uma, o agregado avaliaria menos regras do que promete — e
// uma invariante que não dispara é pior que ausente, porque ela aparece no
// diagrama. É por isso que um medicamento fora do catálogo é ERRO
// (`MedicationNotInCatalogue`) e não um contexto montado pela metade.
import type { Kysely, Transaction } from 'kysely'
import {
  ActiveIngredientId,
  Crm,
  DrugInteraction,
  DrugInteractionCatalogue,
  HealthPlanFormulary,
  HealthPlanId,
  Medication,
  MedicationId,
  Patient,
  PatientId,
  Practitioner,
  PractitionerId,
  PrescribingContext,
  SecondPrescriberPolicy,
  SevereInteractionPolicy,
} from '@hospital/domain'
import { decimal, type EhrDatabase } from './database.ts'
import { MedicationNotInCatalogue, UnknownPatient, UnknownPractitioner } from './errors.ts'

/**
 * O limiar de duração acima do qual um controlado exige um SEGUNDO prescritor
 * (R7).
 *
 * É POLÍTICA DESTE SERVIÇO e não do agregado: o domínio portado recebe o
 * limiar pelo contexto justamente para que o número seja uma decisão de quem
 * opera, não uma constante dentro da regra. Quinze dias, literal, versionado e
 * sem relógio — e o dia em que ele virar configuração de ambiente, a mudança
 * acontece aqui e em nenhum outro lugar.
 */
export const SECOND_PRESCRIBER_THRESHOLD_DAYS = 15

export type EhrExecutor = Kysely<EhrDatabase> | Transaction<EhrDatabase>

export async function loadPrescribingContext(
  database: EhrExecutor,
  patientId: string,
  prescriberCrm: string,
  medicationIds: readonly string[],
): Promise<PrescribingContext> {
  const patientRow = await database
    .selectFrom('patients')
    .select(['id', 'full_name', 'health_plan_id'])
    .where('id', '=', patientId)
    .executeTakeFirst()
  if (patientRow === undefined) throw new UnknownPatient(patientId)

  const allergyRows = await database
    .selectFrom('patient_allergies')
    .select('active_ingredient')
    .where('patient_id', '=', patientId)
    .orderBy('active_ingredient')
    .execute()

  const practitionerRow = await database
    .selectFrom('practitioners')
    .select(['id', 'full_name', 'crm', 'controlled_license'])
    .where('crm', '=', prescriberCrm)
    .executeTakeFirst()
  if (practitionerRow === undefined) throw new UnknownPractitioner(prescriberCrm)

  const requested = [...new Set(medicationIds)].sort()
  const medicationRows =
    requested.length === 0
      ? []
      : await database
          .selectFrom('medications')
          .select([
            'id',
            'name',
            'active_ingredient',
            'controlled',
            'max_daily_dose',
            'max_duration_days',
            'dose_unit',
          ])
          .where('id', 'in', requested)
          .orderBy('id')
          .execute()
  const found = new Set(medicationRows.map((row) => row.id))
  for (const id of requested) {
    if (!found.has(id)) throw new MedicationNotInCatalogue(id)
  }

  // O catálogo INTEIRO, e não só os pares dos itens pedidos. R2 pergunta sobre
  // combinações, e filtrar por ingrediente aqui obrigaria este arquivo a saber
  // como a regra combina — que é precisamente o conhecimento que mora no
  // agregado. O catálogo do seed tem uma linha; quando ele crescer a ponto de
  // isso pesar, o filtro entra com um teste que prove que a regra não mudou.
  const interactionRows = await database
    .selectFrom('drug_interactions')
    .select(['one_ingredient', 'other_ingredient', 'severity'])
    .orderBy('one_ingredient')
    .orderBy('other_ingredient')
    .execute()

  const coverageRows = await database
    .selectFrom('health_plan_coverage')
    .select('active_ingredient')
    .where('health_plan_id', '=', patientRow.health_plan_id)
    .orderBy('active_ingredient')
    .execute()

  return PrescribingContext.of({
    patient: Patient.register({
      id: PatientId.of(patientRow.id),
      name: patientRow.full_name,
      allergies: allergyRows.map((row) => ActiveIngredientId.of(row.active_ingredient)),
      healthPlanId: HealthPlanId.of(patientRow.health_plan_id),
    }),
    prescriber: Practitioner.register({
      id: PractitionerId.of(practitionerRow.id),
      name: practitionerRow.full_name,
      crm: Crm.parse(practitionerRow.crm),
      controlledLicense: practitionerRow.controlled_license,
    }),
    medications: medicationRows.map((row) =>
      Medication.register({
        id: MedicationId.of(row.id),
        name: row.name,
        activeIngredient: ActiveIngredientId.of(row.active_ingredient),
        controlled: row.controlled,
        maxDailyDose: decimal(row.max_daily_dose),
        maxDurationDays: row.max_duration_days,
        unit: row.dose_unit,
      }),
    ),
    interactions: SevereInteractionPolicy.over(
      DrugInteractionCatalogue.of(
        interactionRows.map((row) =>
          DrugInteraction.between(
            ActiveIngredientId.of(row.one_ingredient),
            ActiveIngredientId.of(row.other_ingredient),
            row.severity,
          ),
        ),
      ),
    ),
    secondPrescriber: SecondPrescriberPolicy.aboveDays(SECOND_PRESCRIBER_THRESHOLD_DAYS),
    formulary: HealthPlanFormulary.of(
      HealthPlanId.of(patientRow.health_plan_id),
      coverageRows.map((row) => ActiveIngredientId.of(row.active_ingredient)),
    ),
  })
}
