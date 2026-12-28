// `yarn lint:deps` — as regras de dependência do workspace, com saída legível.
//
// O mesmo código roda dentro do `yarn test` (em `scripts/dependency-rules.spec.ts`),
// onde cada regra é confrontada com a fixture que a derruba. Esta entrada
// existe para quem quer a resposta sem rodar a suíte inteira.
import { cruiseDirectory } from './dependency-rules.ts'

const outcome = cruiseDirectory('.', process.cwd())

process.stdout.write(`${outcome.modules.length} modules in the graph\n`)
if (outcome.violations.length === 0) {
  process.stdout.write('no dependency rule violated.\n')
} else {
  for (const violation of outcome.violations) {
    process.stderr.write(`  ${violation.rule}: ${violation.from} -> ${violation.to}\n`)
  }
  process.exitCode = 1
}
