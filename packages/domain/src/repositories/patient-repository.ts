// origem: clean-vs-ddd@4556c8a43bc12cd03a921da63f7c5f951d5923cc 02-ddd/domain/repositories/patient-repository.ts
// O repositório da raiz de agregado `Patient`.
//
// `findById` devolve `null` e não lança: "não existe" é uma resposta legítima
// de um repositório, e quem decide o que fazer com ela é a camada de aplicação
// — ver `UnknownReference` lá. Um repositório que lança por ausência obriga
// todo chamador a tratar exceção para um caso que não é excepcional.
import type { Patient } from '../model/patient.ts'
import type { PatientId } from '../model/identifiers.ts'

export interface PatientRepository {
  findById(id: PatientId): Promise<Patient | null>
}
