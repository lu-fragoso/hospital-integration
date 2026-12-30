// AS PORTAS — o que um passo chama, sem saber por onde.
//
// Esta é a peça que permite às duas variantes REUSAREM os mesmos sete passos
// em vez de terem duas cópias deles. Um passo não chama gRPC nem chama o banco:
// ele chama uma porta. Quem monta a porta decide o que ela é:
//
//   * o MEDIADOR monta portas REMOTAS — cliente gRPC da Farmácia, cliente HTTP
//     do Prontuário. É ele quem atravessa a rede, e é por isso que o injetor
//     de falha do limite de transporte alcança todos os passos dele;
//   * cada SERVIÇO COREOGRAFADO monta a porta LOCAL dele — a função do próprio
//     serviço — e recusa a do outro. Ele reage a um evento e executa O SEU
//     passo; o passo seguinte é de outro serviço, que reage a outro evento.
//
// Se os passos tivessem duas implementações, a comparação da §7.2 mediria a
// diferença entre as duas cópias, não a diferença entre as duas formas de
// coordenar. Isso está escrito aqui porque é a coisa mais fácil de perder numa
// sessão futura: a tentação é sempre "o handler já tem o banco na mão, chama
// direto".
import type { PrescriptionLineContract } from '@hospital/contracts'
import type { PrescriptionRequest, SagaVariant } from './context.ts'

export interface CreatePrescriptionCommand {
  readonly sagaId: string
  readonly variant: SagaVariant
  readonly request: PrescriptionRequest
}

export interface EhrPort {
  createPrescription(command: CreatePrescriptionCommand): Promise<{ readonly prescriptionId: string }>
  markPrescriptionFulfilled(command: {
    readonly sagaId: string
    readonly prescriptionId: string
    readonly dispensationId: string
  }): Promise<void>
  markPrescriptionUnfulfilled(command: {
    readonly sagaId: string
    readonly prescriptionId: string
    readonly reason: string
  }): Promise<void>
}

export interface PharmacyPort {
  reserveStock(command: {
    readonly sagaId: string
    readonly prescriptionId: string
    readonly items: readonly PrescriptionLineContract[]
  }): Promise<{ readonly reservationId: string }>
  confirmDispensation(command: {
    readonly sagaId: string
    readonly reservationId: string
  }): Promise<{ readonly dispensationId: string }>
  releaseReservation(command: {
    readonly sagaId: string
    readonly reservationId: string
  }): Promise<void>
  cancelDispensation(command: {
    readonly sagaId: string
    readonly dispensationId: string
  }): Promise<void>
}

export interface SagaPorts {
  readonly ehr: EhrPort
  readonly pharmacy: PharmacyPort
}

/**
 * Um passo executado por quem não o possui.
 *
 * Não é um erro defensivo: é a asserção de que, na coreografia, NENHUM serviço
 * executa passo de outro. Se o Prontuário conseguisse chamar `reserveStock`,
 * ele estaria orquestrando a Farmácia — por dentro, sem atravessar fronteira
 * nenhuma — e a quinta armadilha do plano ("a saga que não distribui nada")
 * entraria pela porta da frente.
 */
export class StepNotOwnedByThisService extends Error {
  constructor(
    readonly service: string,
    readonly operation: string,
  ) {
    super(
      `${service} was asked to perform ${operation}, which belongs to another service. In the ` +
        'choreography each service runs ONLY its own steps and publishes what happened; the next ' +
        'step is another service reacting to that event.',
    )
    this.name = 'StepNotOwnedByThisService'
  }
}

function refusingEhrPort(service: string): EhrPort {
  const refuse = (operation: string): never => {
    throw new StepNotOwnedByThisService(service, `EhrPort.${operation}`)
  }
  return {
    createPrescription: () => refuse('createPrescription'),
    markPrescriptionFulfilled: () => refuse('markPrescriptionFulfilled'),
    markPrescriptionUnfulfilled: () => refuse('markPrescriptionUnfulfilled'),
  }
}

function refusingPharmacyPort(service: string): PharmacyPort {
  const refuse = (operation: string): never => {
    throw new StepNotOwnedByThisService(service, `PharmacyPort.${operation}`)
  }
  return {
    reserveStock: () => refuse('reserveStock'),
    confirmDispensation: () => refuse('confirmDispensation'),
    releaseReservation: () => refuse('releaseReservation'),
    cancelDispensation: () => refuse('cancelDispensation'),
  }
}

/**
 * As portas de um serviço coreografado: a sua, de verdade; a do outro,
 * recusando.
 *
 * São DUAS funções e não uma com um parâmetro de serviço, porque uma só
 * exigiria um cast — e um cast aqui seria a única coisa entre "o Prontuário
 * recebeu a porta da Farmácia por engano" e um erro de compilação.
 */
export function ehrLocalPorts(port: EhrPort): SagaPorts {
  return { ehr: port, pharmacy: refusingPharmacyPort('the EHR') }
}

export function pharmacyLocalPorts(port: PharmacyPort): SagaPorts {
  return { ehr: refusingEhrPort('the pharmacy'), pharmacy: port }
}

/** Qual serviço executa um passo. Declarado pelo passo, lido pela medição. */
export type StepService = 'ehr' | 'pharmacy'
