// origem: clean-vs-ddd@4556c8a43bc12cd03a921da63f7c5f951d5923cc 02-ddd/domain/repositories/practitioner-repository.ts
// O repositório da raiz de agregado `Practitioner` — a PESSOA, não o papel.
// `prescriber` é o papel, e ele é um campo da prescrição, não um tipo próprio.
import type { Practitioner } from '../model/practitioner.ts'
import type { PractitionerId } from '../model/identifiers.ts'

export interface PractitionerRepository {
  findById(id: PractitionerId): Promise<Practitioner | null>
}
