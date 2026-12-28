// Fixture negativa: um contrato importando o domínio.
// A regra `contracts-are-the-floor` TEM de disparar sobre este arquivo.
import { leaf } from '../../domain/src/leaf.ts'

export const reached = leaf
