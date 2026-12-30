// OS ATORES DA MATRIZ — declarados uma vez, usados por todos os transportes.
//
// A matriz de conformidade só é uma COMPARAÇÃO se os quatro transportes forem
// perguntados sobre as MESMAS pessoas. Duas listas de atores seriam duas
// perguntas parecidas, e "REST e GraphQL concordam" passaria a significar
// "dois testes diferentes ficaram verdes".
//
// OS NOMES SÃO SINTÉTICOS E OS PACIENTES SÃO OS DO SEED (`PAT-0001`,
// `PAT-0002`). O aviso do topo do README vale aqui: nenhum nome, CRM ou laudo
// pode coincidir com pessoa real, e estes não coincidem com ninguém.
//
// O ATOR QUE IMPORTA É `physicianWithoutCare`. Ele é um médico de verdade, com
// papel de verdade, token válido de verdade — e o paciente não é dele. É a
// negação que a §7.5 chama de "a que todo mundo esquece", e é por isso que ele
// tem nome próprio em vez de ser montado dentro de um teste.
import type { TokenRequest } from './issuer.ts'

/** Os pacientes do seed. Repetidos aqui para o pacote de segurança não depender do de persistência. */
export const PATIENT_UNDER_CARE = 'PAT-0001'
export const PATIENT_NOT_UNDER_CARE = 'PAT-0002'

export interface Actor extends TokenRequest {
  /** O que ele é, em uma linha, para o nome do caso de teste. */
  readonly describedAs: string
}

export const PHYSICIAN_WITH_CARE: Actor = {
  describedAs: 'a physician who is responsible for PAT-0001',
  subject: 'physician-with-care',
  roles: ['physician'],
  practitionerId: 'CRM/MG 100001',
  patientsUnderCare: [PATIENT_UNDER_CARE],
}

export const PHYSICIAN_WITHOUT_CARE: Actor = {
  describedAs: 'a physician who is responsible for somebody else',
  subject: 'physician-without-care',
  roles: ['physician'],
  practitionerId: 'CRM/MG 100002',
  patientsUnderCare: ['PAT-9999'],
}

export const PHARMACIST: Actor = {
  describedAs: 'a pharmacist, who dispenses and reads no medical record',
  subject: 'pharmacist-on-duty',
  roles: ['pharmacist'],
  practitionerId: 'CRF/MG 200001',
}

export const PATIENT_HIMSELF: Actor = {
  describedAs: 'the patient PAT-0001, reading his own data',
  subject: 'patient-pat-0001',
  roles: ['patient'],
  patientId: PATIENT_UNDER_CARE,
}

export const OTHER_PATIENT: Actor = {
  describedAs: 'the patient PAT-0002, reaching for somebody else',
  subject: 'patient-pat-0002',
  roles: ['patient'],
  patientId: PATIENT_NOT_UNDER_CARE,
}

/**
 * Um token tecnicamente válido e sem papel nenhum que esta plataforma conheça.
 *
 * Ele existe porque "autenticado" e "autorizado" são duas coisas, e um
 * verificador que confundisse as duas deixaria entrar quem provou identidade
 * sem provar direito. A negação dele é `deny:<recurso>.<ação>`, igual à dos
 * outros — e isso é deliberado: a resposta não distingue "sem papel" de "papel
 * errado", para não entregar informação de política a quem não passou nela.
 */
export const STRANGER: Actor = {
  describedAs: 'somebody with a valid token and no role this platform knows',
  subject: 'stranger-with-a-valid-token',
  roles: ['nurse'],
}

export const ACTORS: readonly Actor[] = [
  PHYSICIAN_WITH_CARE,
  PHYSICIAN_WITHOUT_CARE,
  PHARMACIST,
  PATIENT_HIMSELF,
  OTHER_PATIENT,
  STRANGER,
]
