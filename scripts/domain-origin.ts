// O GUARDA DE ORIGEM DO DOMÍNIO.
//
// A §6.1 do spec diz que o modelo de prescrição produzido no `clean-vs-ddd` **é
// o que roda aqui**. Os dois são repositórios git independentes; não há
// workspace que os ligue. "O modelo produzido lá roda aqui" só pode significar
// uma coisa verificável: **cópia versionada com verificação de deriva**.
//
// Sem este guarda, a frase vira decoração em duas semanas — alguém corrige um
// bug aqui, o irmão fica para trás, e os dois repositórios passam a afirmar que
// têm o mesmo domínio tendo domínios diferentes. É a mesma classe de falha que
// este projeto já cometeu na prosa, aplicada a código.
//
// TRÊS CHECAGENS, e a terceira é a única que precisa do irmão em disco:
//
//   1. **cabeçalho** — todo arquivo sob `packages/domain/src` começa com
//      `// origem: clean-vs-ddd@<sha> <caminho no irmão>`, e o `<sha>` é o
//      mesmo pinado em `docs/traceability.json`. Um arquivo NOVO escrito aqui
//      dentro não tem cabeçalho e fica vermelho — é assim que "portado" deixa
//      de ser uma palavra;
//   2. **cobertura** — o conjunto de arquivos encontrados no disco é o conjunto
//      que o manifesto lista. Arquivo apagado e arquivo acrescentado são
//      diagnósticos diferentes, e os dois têm de aparecer;
//   3. **deriva** — o conteúdo depois do cabeçalho é comparado BYTE A BYTE com
//      o arquivo do irmão no commit pinado, lido por `git show`. Divergir sem
//      o SHA ter sido atualizado é build vermelho.
//
// Quando o irmão não está em disco, a terceira se declara NÃO EXECUTADA, e
// `REQUIRE_SIBLING_VERIFICATION=1` transforma isso em erro — é como o CI a
// torna obrigatória. "Não rodou" e "rodou e passou" nunca são o mesmo verde.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { loadTraceability, siblingPathFor } from './traceability.ts'

export const DOMAIN_SOURCE_ROOT = 'packages/domain/src'
export const SIBLING = 'clean-vs-ddd'

const HEADER = /^\/\/ origem: clean-vs-ddd@([0-9a-f]{40}) (\S+)\n/

export interface PortedFile {
  /** Caminho local, relativo à raiz, com `/`. */
  readonly local: string
  /** Caminho dentro do repositório irmão. */
  readonly sibling: string
  readonly commit: string
  /** O conteúdo sem a linha de cabeçalho — o que é comparado com o irmão. */
  readonly body: string
}

export function listSourceFiles(repositoryRoot: string): readonly string[] {
  const found: string[] = []
  const walk = (relative: string): void => {
    for (const entry of readdirSync(join(repositoryRoot, relative)).sort()) {
      const next = `${relative}/${entry}`
      if (statSync(join(repositoryRoot, next)).isDirectory()) walk(next)
      else if (entry.endsWith('.ts')) found.push(next)
    }
  }
  walk(DOMAIN_SOURCE_ROOT)
  return found
}

export class MissingOrigin extends Error {
  constructor(file: string) {
    super(
      `${file} does not start with "// origem: clean-vs-ddd@<sha> <path>". Everything under ` +
        `${DOMAIN_SOURCE_ROOT} is ported, never written here: a file without the header is ` +
        'silent drift, and the public surface of the package lives in packages/domain/index.ts.',
    )
    this.name = 'MissingOrigin'
  }
}

export function readPortedFile(repositoryRoot: string, local: string): PortedFile {
  const text = readFileSync(join(repositoryRoot, local), 'utf8')
  const match = HEADER.exec(text)
  if (match === null) throw new MissingOrigin(local)
  const commit = match[1] as string
  const sibling = match[2] as string
  return { local, sibling, commit, body: text.slice(match[0].length) }
}

export interface HeaderCheck {
  readonly problems: readonly string[]
  readonly files: readonly PortedFile[]
}

export function checkHeaders(repositoryRoot: string): HeaderCheck {
  const pinned = loadTraceability(repositoryRoot).pinnedSiblings[SIBLING]
  const problems: string[] = []
  const files: PortedFile[] = []
  if (pinned === undefined) {
    return { problems: [`${SIBLING} is not pinned in docs/traceability.json`], files: [] }
  }
  for (const local of listSourceFiles(repositoryRoot)) {
    try {
      const file = readPortedFile(repositoryRoot, local)
      files.push(file)
      if (file.commit !== pinned.commit) {
        problems.push(
          `${local} carries ${file.commit}, but docs/traceability.json pins ${pinned.commit}`,
        )
      }
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error))
    }
  }
  return { problems, files }
}

export interface DriftCheck {
  readonly problems: readonly string[]
  /** Quantos arquivos foram de fato comparados contra o irmão. */
  readonly compared: number
  readonly siblingAvailable: boolean
}

export function checkDrift(
  repositoryRoot: string,
  files: readonly PortedFile[],
  environment: NodeJS.ProcessEnv,
): DriftCheck {
  const pinned = loadTraceability(repositoryRoot).pinnedSiblings[SIBLING]
  const siblingPath = siblingPathFor(SIBLING, environment)
  if (pinned === undefined || siblingPath === undefined) {
    return { problems: [], compared: 0, siblingAvailable: false }
  }
  const problems: string[] = []
  let compared = 0
  for (const file of files) {
    let original: string
    try {
      original = execFileSync(
        'git',
        ['-C', siblingPath, 'show', `${pinned.commit}:${file.sibling}`],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      )
    } catch (error) {
      problems.push(`${file.local}: ${file.sibling} is not in ${SIBLING}@${pinned.commit} — ${String(error)}`)
      continue
    }
    compared += 1
    // `git show` devolve o blob com LF; `.gitattributes` garante LF dos dois
    // lados, e é por isso que esta comparação pode ser byte a byte em vez de
    // "ignorando espaço em branco" — que é como uma comparação deixa de pegar
    // uma mudança de verdade.
    if (original !== file.body) {
      problems.push(
        `${file.local} diverged from ${SIBLING}@${pinned.commit} ${file.sibling}. Fix it in the ` +
          'sibling, measure it there, and re-port with the new SHA — that is what makes "the ' +
          'model produced there runs here" mean anything.',
      )
    }
  }
  return { problems, compared, siblingAvailable: true }
}
