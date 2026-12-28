// Fixture negativa: a persistência importando o domínio.
// A regra `persistence-does-not-define-the-domain` TEM de disparar aqui.
import { leaf } from '../../domain/src/leaf.ts'

export const reached = leaf
