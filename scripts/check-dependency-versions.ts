// `yarn check:dependency-versions` — o mesmo guarda que o `yarn test` roda,
// chamável sozinho.
//
// Existe para que a resposta à pergunta "o monorepo mantém versão uniforme?"
// seja um comando com saída, e não um parágrafo no README. É o segundo dos
// dois ganhos que a §7.7 atribui ao monorepo; o primeiro (mudar contrato e
// consumidores no mesmo commit) é verificado pelo `yarn build`, que quebra no
// consumidor esquecido.
import {
  EXCEPTIONS,
  describeConflict,
  findConflicts,
  findStaleExceptions,
  readWorkspaceManifests,
} from './dependency-versions.ts'

const manifests = readWorkspaceManifests(process.cwd())
const conflicts = findConflicts(manifests, EXCEPTIONS)
const stale = findStaleExceptions(manifests, EXCEPTIONS)

process.stdout.write(`${manifests.length} workspace manifests read:\n`)
for (const manifest of manifests) process.stdout.write(`  ${manifest.path}\n`)

if (conflicts.length > 0) {
  process.stderr.write('\nthe same dependency is declared at two different ranges:\n')
  for (const conflict of conflicts) process.stderr.write(`  ${describeConflict(conflict)}\n`)
}
if (stale.length > 0) {
  process.stderr.write('\nthese exceptions no longer suppress anything and must be removed:\n')
  for (const exception of stale) process.stderr.write(`  ${exception.dependency}\n`)
}

if (conflicts.length > 0 || stale.length > 0) {
  process.exitCode = 1
} else {
  process.stdout.write('\nno dependency drifts between packages.\n')
}
