// Fixture negativa: código de verdade importando uma fixture.
// A regra `nothing-imports-the-fixtures` TEM de disparar sobre este arquivo.
import { leaf } from './scripts/fixtures/leaf.ts'

export const reached = leaf
