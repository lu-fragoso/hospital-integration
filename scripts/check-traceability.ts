// `yarn check:traceability` — as quatro verificações de rastreabilidade,
// chamáveis sozinhas, mais o guarda de prosa.
//
// O mesmo código roda dentro do `yarn test` (em `scripts/traceability.spec.ts`
// e `scripts/prose-guard.spec.ts`), e portanto no CI. Esta entrada existe para
// que a pergunta "as citações aos repositórios irmãos ainda são verdade?"
// tenha um comando com saída, e não um parágrafo.
//
// `REQUIRE_SIBLING_VERIFICATION=1` transforma "o irmão não está em disco" em
// erro. Sem isso, a verificação online se declara NÃO EXECUTADA — que é
// honesto, e é diferente de ter passado.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  checkDerivations,
  checkReadme,
  checkStructure,
  loadTraceability,
  verifyAgainstSiblings,
} from './traceability.ts'
import {
  anchorRoot,
  extractAnchors,
  findMismatches,
  readLocalResults,
  readProseFiles,
} from './prose-guard.ts'

const root = process.cwd()
const document = loadTraceability(root)
const readme = readFileSync(join(root, 'README.md'), 'utf8')

const problems: string[] = [
  ...checkStructure(document),
  ...checkDerivations(document).problems,
  ...checkReadme(document, readme).problems,
]

const online = verifyAgainstSiblings(document, process.env)
problems.push(...online.problems)

const prose = readProseFiles(root)
const anchors = prose.flatMap((file) => extractAnchors(file.file, file.markdown))
try {
  // A raiz tem duas metades desde a Fase 1: a rastreabilidade do irmão e os
  // `results.json` deste repositório.
  for (const mismatch of findMismatches(anchors, anchorRoot(document, readLocalResults(root)))) {
    problems.push(
      `${mismatch.file} says ${mismatch.written} for hi:${mismatch.path}, ` +
        `but the anchor root says ${mismatch.actual}`,
    )
  }
} catch (error) {
  problems.push(String(error))
}

process.stdout.write(`${Object.keys(document.decisions).length} decisions read\n`)
process.stdout.write(`${anchors.length} prose anchors resolved across ${prose.length} files\n`)
process.stdout.write(`${online.verified} values compared against sibling artifacts\n`)
if (online.skippedSiblings.length > 0) {
  const line = `siblings not on disk, online verification NOT PERFORMED for: ${online.skippedSiblings.join(', ')}\n`
  if (process.env['REQUIRE_SIBLING_VERIFICATION'] === '1') {
    problems.push(line.trim())
  } else {
    process.stdout.write(line)
  }
}

if (problems.length > 0) {
  process.stderr.write('\n')
  for (const problem of problems) process.stderr.write(`  ${problem}\n`)
  process.exitCode = 1
} else {
  process.stdout.write('\ntraceability is consistent with the sibling artifacts and with the prose.\n')
}
