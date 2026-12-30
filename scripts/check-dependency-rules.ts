// `yarn lint:deps` — as regras de dependência do workspace, com saída legível.
//
// O mesmo código roda dentro do `yarn test` (em `scripts/dependency-rules.spec.ts`),
// onde cada regra é confrontada com a fixture que a derruba. Esta entrada
// existe para quem quer a resposta sem rodar a suíte inteira.
import { cruiseDirectory } from './dependency-rules.ts'

const outcome = cruiseDirectory('.', process.cwd())

process.stdout.write(`${outcome.modules.length} modules in the graph\n`)
if (outcome.unresolved.length > 0) {
  // Uma aresta que não resolve não entra no grafo, e uma regra sobre um alvo
  // ausente nunca dispara. É erro, não aviso.
  for (const unresolved of outcome.unresolved) {
    process.stderr.write(`  UNRESOLVED: ${unresolved.from} -> ${unresolved.module}\n`)
  }
  process.exitCode = 1
}
if (outcome.violations.length === 0) {
  process.stdout.write('no dependency rule violated.\n')
} else {
  for (const violation of outcome.violations) {
    process.stderr.write(`  ${violation.rule}: ${violation.from} -> ${violation.to}\n`)
  }
  process.exitCode = 1
}
