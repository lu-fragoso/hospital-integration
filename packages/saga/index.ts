// A superfície pública do pacote de saga.
//
// ATENÇÃO AO QUE NÃO ESTÁ AQUI: NADA DE `orchestration/`. Nem a sequência,
// nem o mediador que a consome.
//
// E a razão é mecânica, não estética. A regra
// `only-the-orchestrator-knows-the-sequence` do `dependency-cruiser` é de
// ALCANÇABILIDADE: ela proíbe os serviços de CHEGAR a
// `packages/saga/orchestration/`, por qualquer caminho. Um índice que
// reexportasse o mediador abriria esse caminho para todo mundo que importa
// `@hospital/saga` — a regra ficaria vermelha, e a saída fácil seria afrouxá-la
// para "direto apenas", que é como ela deixaria de proibir o que importa.
//
// Quem precisa da orquestração entra pelo subcaminho `@hospital/saga/orchestration`,
// declarado no `exports` do `package.json`. Hoje o único consumidor dele é
// `apps/orchestrator`.
export {
  emptyContext,
  isChoreographed,
  isStepName,
  required,
  stockLinesOf,
  variantOf,
  CHOREOGRAPHY_SAGA_PREFIX,
  MAXIMUM_ATTEMPTS,
  ORCHESTRATION_SAGA_PREFIX,
  MissingSagaContext,
  SAGA_VARIANTS,
  STEP_NAMES,
  UnknownSagaVariant,
  type PrescriptionLineRequest,
  type PrescriptionRequest,
  type PrescriptionSagaContext,
  type SagaContextPatch,
  type SagaVariant,
  type StepName,
} from './context.ts'
export { isRetryable, StepRefused } from './failure.ts'
export {
  ehrLocalPorts,
  pharmacyLocalPorts,
  StepNotOwnedByThisService,
  type CreatePrescriptionCommand,
  type EhrPort,
  type PharmacyPort,
  type SagaPorts,
  type StepService,
} from './ports.ts'
export { withPatch, type SagaStep, type StepKind } from './steps/step.ts'
export { catalogueOfSteps, serviceOf, stepNamed } from './steps/catalogue.ts'
export { CreatePrescription } from './steps/create-prescription.ts'
export { ReserveStock } from './steps/reserve-stock.ts'
export { ConfirmDispensation } from './steps/confirm-dispensation.ts'
export { MarkPrescriptionFulfilled } from './steps/mark-prescription-fulfilled.ts'
export { CancelDispensation } from './steps/cancel-dispensation.ts'
export { ReleaseReservation } from './steps/release-reservation.ts'
export {
  COMPENSATED_WITHOUT_REASON,
  MarkPrescriptionUnfulfilled,
} from './steps/mark-prescription-unfulfilled.ts'
export {
  completedSteps,
  conclusionOf,
  countStepFailures,
  failedCompensations,
  readSagaLog,
  recordSagaStep,
  SAGA_CONCLUSIONS,
  SAGA_OUTCOMES,
  type SagaConclusion,
  type SagaLogEntry,
  type SagaLogRecord,
  type SagaOutcome,
} from './log/saga-log.ts'
export {
  directInvocation,
  reactedEvents,
  sagaReactionHandler,
  CHOREOGRAPHY_PAYLOAD_VERSION,
  type ChoreographyDependencies,
  type Exhaustion,
  type Reaction,
  type StepInvocation,
} from './choreography/saga-consumer.ts'
export { EHR_REACTIONS } from './choreography/ehr-reactions.ts'
export { PHARMACY_REACTIONS } from './choreography/pharmacy-reactions.ts'
export {
  faultInjectionEnabledIn,
  parseFaultPlan,
  FaultPlan,
  FAULT_KINDS,
  InjectedTransportFault,
  InvalidFaultPlan,
  type FaultKind,
  type FaultPlanEntry,
} from './fault-injection/plan.ts'
export {
  faultInjectingBeforeHandler,
  faultInjectingServerInterceptor,
  faultInjectingStepInvocation,
  stepOfGrpcPath,
  type StepOfRoute,
} from './fault-injection/boundaries.ts'
export {
  faultInjectionRoutes,
  translateFaultInjectionError,
} from './fault-injection/routes.ts'
