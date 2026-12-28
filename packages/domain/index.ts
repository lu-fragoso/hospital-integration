// A superfície pública do pacote de domínio.
//
// ESTE ARQUIVO NÃO É PORTADO e por isso não tem cabeçalho `// origem:`. Tudo o
// que está sob `src/` veio do `clean-vs-ddd` e é conferido byte a byte contra
// o SHA pinado em `docs/traceability.json` — ver
// `scripts/check-domain-origin.ts`. A regra do guarda é literal: **todo**
// arquivo sob `src/` tem de estar no manifesto. Um arquivo escrito aqui dentro
// de `src/` é deriva silenciosa, e é isso que o guarda recusa.
//
// A consequência prática: quando a Fase 1 precisar de algo que o domínio não
// tem, a mudança é feita NO `clean-vs-ddd`, medida lá, e re-portada aqui com o
// SHA novo. É o que faz "o modelo produzido lá roda aqui" (§6.1) significar
// alguma coisa.
export { Crm } from './src/model/crm.ts'
export { Dosage, type DosageAttributes } from './src/model/dosage.ts'
export {
  DrugInteraction,
  DrugInteractionCatalogue,
  type InteractionSeverity,
} from './src/model/drug-interaction.ts'
export { HealthPlanFormulary } from './src/model/health-plan-formulary.ts'
export {
  ActiveIngredientId,
  HealthPlanId,
  InvalidIdentifier,
  MedicationId,
  PatientId,
  PractitionerId,
  PrescriptionId,
  type Identifier,
} from './src/model/identifiers.ts'
export { Medication, type MedicationAttributes } from './src/model/medication.ts'
export { Patient, type PatientAttributes } from './src/model/patient.ts'
export { Practitioner, type PractitionerAttributes } from './src/model/practitioner.ts'
export {
  PrescribedMedication,
  type PrescribedMedicationAttributes,
} from './src/model/prescribed-medication.ts'
export {
  PrescribingContext,
  type PrescribingContextAttributes,
} from './src/model/prescribing-context.ts'
export { PrescriptionDate } from './src/model/prescription-date.ts'
export { PrescriptionItem } from './src/model/prescription-item.ts'
export {
  Prescription,
  type PrescriptionLine,
  type PrescriptionOrder,
  type PrescriptionSnapshot,
  type RenewalOrder,
} from './src/model/prescription.ts'
export { RenewalPolicy } from './src/model/renewal-policy.ts'
export {
  SecondPrescriberAuthorization,
  type SecondPrescriberAuthorizationAttributes,
} from './src/model/second-prescriber-authorization.ts'
export { SecondPrescriberPolicy } from './src/model/second-prescriber-policy.ts'
export { SubstitutionRefusalReason } from './src/model/substitution-refusal-reason.ts'
export { InvariantViolation } from './src/errors/invariant-violation.ts'
export { PrescriptionRejected, type RejectionCode } from './src/errors/prescription-rejected.ts'
export {
  SevereInteractionPolicy,
  type SevereConflict,
} from './src/services/severe-interaction-policy.ts'
export type { DrugInteractionRepository } from './src/repositories/drug-interaction-repository.ts'
export type { HealthPlanFormularyRepository } from './src/repositories/health-plan-formulary-repository.ts'
export type { MedicationRepository } from './src/repositories/medication-repository.ts'
export type { PatientRepository } from './src/repositories/patient-repository.ts'
export type { PractitionerRepository } from './src/repositories/practitioner-repository.ts'
export type { PrescriptionRepository } from './src/repositories/prescription-repository.ts'
