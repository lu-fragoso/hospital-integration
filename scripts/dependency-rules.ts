// O lado síncrono do guarda de regra de dependência. Ver
// `scripts/depcruise-runner.mjs` para por que há um processo filho no meio.
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

// `createRequire` e não `require`: este arquivo roda transpilado para CommonJS
// pelo require-hook (onde `require` existe) E dentro do vitest como ESM (onde
// ele não existe). Um `require` cru funcionaria num caminho e quebraria no
// outro, que é a forma mais chata de divergência entre teste e runtime.
const requireFromHere = createRequire(__filename)

export interface Violation {
  readonly rule: string
  readonly from: string
  readonly to: string
}

export interface UnresolvedImport {
  readonly from: string
  readonly module: string
}

export interface CruiseOutcome {
  readonly modules: readonly string[]
  /**
   * Os imports que o resolvedor NÃO encontrou.
   *
   * Eles importam porque uma aresta que não resolve não existe no grafo, e uma
   * regra sobre um alvo ausente nunca dispara. Ver o comentário em
   * `scripts/depcruise-runner.mjs`.
   */
  readonly unresolved: readonly UnresolvedImport[]
  readonly violations: readonly Violation[]
}

export function cruiseDirectory(
  baseDirectory: string,
  repositoryRoot: string,
  entries: readonly string[] = [],
): CruiseOutcome {
  const output = execFileSync(
    process.execPath,
    [join(repositoryRoot, 'scripts', 'depcruise-runner.mjs'), baseDirectory, repositoryRoot, ...entries],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  )
  return JSON.parse(output) as CruiseOutcome
}

/** Os nomes das regras declaradas, lidos do próprio arquivo de configuração. */
export function declaredRuleNames(repositoryRoot: string): readonly string[] {
  const configuration = requireFromHere(join(repositoryRoot, '.dependency-cruiser.js')) as {
    forbidden: { name: string }[]
  }
  return configuration.forbidden.map((rule) => rule.name).sort()
}

export const FIXTURE_ROOT = 'scripts/fixtures/depcruise'

/** Uma fixture por regra, e o nome do diretório É o nome da regra que ela derruba. */
export function listNegativeFixtures(repositoryRoot: string): readonly string[] {
  return readdirSync(join(repositoryRoot, FIXTURE_ROOT))
    .filter((entry) => statSync(join(repositoryRoot, FIXTURE_ROOT, entry)).isDirectory())
    .sort()
}

export function violatedRuleNames(outcome: CruiseOutcome): readonly string[] {
  return [...new Set(outcome.violations.map((violation) => violation.rule))].sort()
}
