// O VOCABULÁRIO DA SAGA — e ele é o mesmo nas duas variantes.
//
// Este arquivo não sabe quem decide a ordem. Ele declara os sete passos pelo
// nome, o estado que atravessa a saga, e como se lê a variante a partir do
// identificador. Tudo o que diferencia orquestração de coreografia mora em
// `orchestration/` e `choreography/`; se alguma coisa daqui precisasse saber
// qual das duas está rodando, a comparação da §7.2 deixaria de comparar duas
// fiações do mesmo conjunto de passos.
//
// POR QUE OS NOMES SÃO ESTES. São os da §7.2 do spec, por extenso:
//
//     S1 CreatePrescription        (ehr)       prescription: pending
//     S2 ReserveStock              (pharmacy)  reservation: held
//     S3 ConfirmDispensation       (pharmacy)  dispensation: confirmed
//     S4 MarkPrescriptionFulfilled (ehr)       prescription: fulfilled
//
//     C3 CancelDispensation          (pharmacy) desfaz S3
//     C2 ReleaseReservation          (pharmacy) desfaz S2
//     C1 MarkPrescriptionUnfulfilled (ehr)      desfaz S1 + notifica o prescritor
//
// Os mesmos nomes aparecem como RPC no `pharmacy.proto`, como rota no
// Prontuário, como `step` no log de saga e como chave do plano de injeção de
// falha. UM nome por passo, em todos os lugares: um mapa entre dois
// vocabulários é onde os dois lados passam a discordar, e aqui a discordância
// seria silenciosa — a injeção simplesmente deixaria de acontecer, e um
// cenário de compensação passaria verde por nunca ter falhado.

import { ContractViolation, type PrescriptionLineContract } from '@hospital/contracts'

export const STEP_NAMES = [
  'CreatePrescription',
  'ReserveStock',
  'ConfirmDispensation',
  'MarkPrescriptionFulfilled',
  'CancelDispensation',
  'ReleaseReservation',
  'MarkPrescriptionUnfulfilled',
] as const

export type StepName = (typeof STEP_NAMES)[number]

export function isStepName(value: string): value is StepName {
  return (STEP_NAMES as readonly string[]).includes(value)
}

export type SagaVariant = 'orchestration' | 'choreography'

export const SAGA_VARIANTS: readonly SagaVariant[] = ['orchestration', 'choreography']

/**
 * QUANTAS TENTATIVAS ANTES DE DESISTIR. Contagem, nunca tempo.
 *
 * O plano é explícito: "A mensagem vai para a dead-letter exchange depois de um
 * número PINADO de tentativas (contagem, não tempo)". Três é o número, e ele é
 * o mesmo nas duas variantes — o mediador conta as suas chamadas, o consumidor
 * coreografado conta as entregas, e as duas políticas desistem no mesmo ponto.
 * Dois números diferentes fariam a comparação da §7.2 medir a política em vez
 * da variante.
 *
 * NÃO HÁ ESPERA ENTRE TENTATIVAS. Nenhum backoff, nenhum `setTimeout`: a
 * tentativa seguinte acontece quando o pump é acionado de novo, que é um ato
 * explícito. Backoff é a resposta certa em produção e é a resposta errada numa
 * suíte — ele troca determinismo por tempo de parede.
 */
export const MAXIMUM_ATTEMPTS = 3

/** O prefixo que o MEDIADOR usa para os identificadores que ele aloca. */
export const ORCHESTRATION_SAGA_PREFIX = 'SAGA-O-'

/** O prefixo que o PRONTUÁRIO usa quando a saga é coreografada. */
export const CHOREOGRAPHY_SAGA_PREFIX = 'SAGA-'

export class UnknownSagaVariant extends Error {
  constructor(sagaId: string) {
    super(
      `"${sagaId}" does not name a saga of this platform. A saga id says who allocated it: ` +
        `"${ORCHESTRATION_SAGA_PREFIX}" for the mediator, "${CHOREOGRAPHY_SAGA_PREFIX}" for the ` +
        'EHR. Guessing the variant from anything else would make a message be handled by the ' +
        'wrong half of the system.',
    )
    this.name = 'UnknownSagaVariant'
  }
}

/**
 * A VARIANTE, LIDA DO IDENTIFICADOR — e ela não é guardada em coluna nenhuma.
 *
 * Guardá-la ao lado do identificador criaria dois lugares que dizem a mesma
 * coisa e podem divergir; é a armadilha do "campo publicado derivado de nada"
 * na forma de banco. O prefixo é alocado por quem começa a saga e nunca muda
 * depois, então ele É o fato.
 */
export function variantOf(sagaId: string): SagaVariant {
  if (sagaId.startsWith(ORCHESTRATION_SAGA_PREFIX)) return 'orchestration'
  if (sagaId.startsWith(CHOREOGRAPHY_SAGA_PREFIX)) return 'choreography'
  throw new UnknownSagaVariant(sagaId)
}

export function isChoreographed(sagaId: string): boolean {
  return variantOf(sagaId) === 'choreography'
}

/** Uma linha da prescrição como ela é PEDIDA, com posologia e unidades. */
export interface PrescriptionLineRequest {
  readonly medicationId: string
  readonly dosage: {
    readonly amount: number
    readonly unit: string
    readonly frequencyPerDay: number
    readonly durationDays: number
  }
  readonly quantity: number
  readonly substitutionRefusalReason: string | null
}

export interface PrescriptionRequest {
  readonly patientId: string
  readonly prescriberCrm: string
  /** `YYYY-MM-DD`. Fato clínico, vindo do pedido — nunca do relógio. */
  readonly issuedOn: string
  readonly lines: readonly PrescriptionLineRequest[]
}

/**
 * O ESTADO QUE ATRAVESSA A SAGA.
 *
 * Na orquestração ele é acumulado pelo mediador, passo a passo. Na coreografia
 * ele é RECONSTRUÍDO a cada reação, a partir do evento que chegou — e é por
 * isso que todo campo é anulável: um serviço que reage a `reservation.released`
 * sabe a reserva e a prescrição, e não sabe (nem precisa saber) a dispensação.
 *
 * O passo que precisa de um campo o EXIGE na hora de executar, e falha dizendo
 * o nome dele. Um passo que seguisse em frente com `null` chamaria a Farmácia
 * com `reservation_id` vazio, e a recusa apareceria como erro de contrato três
 * saltos adiante.
 */
export interface PrescriptionSagaContext {
  readonly sagaId: string
  readonly variant: SagaVariant
  /** Só o mediador tem o pedido inteiro: é ele que executa S1. */
  readonly request: PrescriptionRequest | null
  readonly prescriptionId: string | null
  /** O que S2 precisa reservar. Vem do pedido ou do evento `prescription.created`. */
  readonly lines: readonly PrescriptionLineContract[] | null
  readonly reservationId: string | null
  readonly dispensationId: string | null
  /** Por que a saga está compensando. Diagnóstico, nunca entrada de decisão. */
  readonly reason: string | null
}

export type SagaContextPatch = Partial<PrescriptionSagaContext>

export function emptyContext(sagaId: string): PrescriptionSagaContext {
  return {
    sagaId,
    variant: variantOf(sagaId),
    request: null,
    prescriptionId: null,
    lines: null,
    reservationId: null,
    dispensationId: null,
    reason: null,
  }
}

/**
 * Exige um campo do contexto, nomeando-o quando ele falta.
 *
 * `MissingSagaContext` e não `ContractViolation`: a falta de um campo aqui não
 * é um payload malformado, é um passo sendo executado fora da ordem em que ele
 * faz sentido — e confundir os dois faria um defeito de sequência parecer um
 * defeito de contrato.
 */
export class MissingSagaContext extends Error {
  constructor(
    readonly step: StepName,
    readonly field: string,
  ) {
    super(
      `${step} needs ${field} and the saga context does not carry it. A step running before the ` +
        'one that produces what it consumes is a sequencing defect, not a malformed message.',
    )
    this.name = 'MissingSagaContext'
  }
}

export function required<Value>(
  value: Value | null,
  step: StepName,
  field: string,
): Value {
  if (value === null) throw new MissingSagaContext(step, field)
  return value
}

/** As linhas, do ponto de vista do estoque, extraídas do pedido clínico. */
export function stockLinesOf(request: PrescriptionRequest): readonly PrescriptionLineContract[] {
  if (request.lines.length === 0) {
    throw new ContractViolation('a prescription with no line reserves nothing')
  }
  return request.lines.map((line) => ({
    medicationId: line.medicationId,
    quantity: line.quantity,
  }))
}
