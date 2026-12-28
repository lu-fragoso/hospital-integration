// Fixture negativa: o domínio importando uma biblioteca.
// A regra `domain-is-pure` TEM de disparar sobre este arquivo.
import type { Client } from 'pg'

export type Leaked = Client
