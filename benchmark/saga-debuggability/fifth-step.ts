// QUANTOS SERVIÇOS MUDAM PARA INSERIR UM QUINTO PASSO — executado, nunca
// estimado.
//
// O plano é categórico sobre esta linha da tabela da §7.2: "**Executado de
// verdade numa branch descartável**, com `git diff --numstat`, não estimado".
// Então ele foi: duas branches, uma por variante, com o MESMO quinto passo
// inserido NO MEIO da saga, e o `git diff` de cada uma está versionado ao lado
// deste arquivo.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE O DIFF É COMMITADO E A BRANCH NÃO.
//
// Uma branch descartável que ninguém mais vê transforma o número num relato:
// "nós medimos, confie". Um patch versionado é verificável por quem lê —
// `git apply --numstat` reproduz a contagem, `git apply --check` prova que ele
// ainda se aplica a este commit, e `git apply` o traz de volta para quem
// quiser ver o código. As duas coisas rodam DENTRO do gerador, de modo que o
// número do `results.json` é derivado do patch toda vez em que o artefato é
// regenerado, e não copiado de uma anotação.
//
// E se um dia o patch deixar de se aplicar, o build fica vermelho. Isso é o
// comportamento desejado: significa que a saga mudou debaixo da medição, e um
// número medido sobre um código que já não existe é exatamente a afirmação que
// sobrevive na prosa depois de deixar de ser verdade.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE FOI INSERIDO, e por que no MEIO.
//
// `AuthoriseCoverage` (ehr), entre S2 e S3: o plano de saúde precisa autorizar
// a dispensação antes de ela ser confirmada; `RevokeCoverageAuthorisation`
// (ehr) a desfaz. Entre S2 e S3 e não no fim, porque no fim a comparação não
// teria conteúdo: um passo APENDADO não obriga nenhum passo existente a mudar
// em nenhuma das duas variantes, e a pergunta da §7.2 é precisamente sobre o
// que o vizinho precisa saber. No meio, a orquestração insere uma linha numa
// lista e a coreografia precisa RELIGAR o gatilho do passo seguinte — que já
// funcionava, noutro serviço.
//
// AS BRANCHES COMPILAM E NÃO SÃO TESTADAS, e a distinção está declarada:
// `tsc --noEmit` passa nas duas, e a suíte não — porque `matrix.spec.ts` pina
// os quatro passos pelo nome. Isso não é um teste quebrado: é a matriz sendo
// especificação. Um quinto passo é uma mudança de contrato da saga, e uma
// especificação que aceitasse em silêncio um passo que ninguém declarou não
// seria especificação nenhuma.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { REPOSITORY_ROOT } from '@hospital/persistence'

export const PATCH_DIRECTORY = join('benchmark', 'saga-debuggability', 'fifth-step')

export const PATCHES = {
  orchestration: 'orchestration.patch',
  choreography: 'choreography.patch',
} as const

export interface ChangedFile {
  readonly path: string
  readonly added: number
  readonly removed: number
}

export interface FifthStepCost {
  /** A resposta da §7.2: quantos PROCESSOS do compose precisam de alteração. */
  readonly servicesChangedToAddStep: number
  readonly servicesChanged: readonly string[]
  /** Workspaces do monorepo tocados, serviços incluídos. */
  readonly workspacesChanged: readonly string[]
  readonly filesChanged: number
  readonly linesAdded: number
  readonly linesRemoved: number
  /**
   * Arquivos que JÁ FUNCIONAVAM e precisaram mudar por causa do passo novo.
   *
   * É a pergunta da §7.2 na forma mais crua que ela tem. Um passo novo que
   * obriga um serviço existente a mudar o gatilho dele é acoplamento; um que
   * não obriga, não é.
   */
  readonly existingWiringRewired: readonly string[]
  readonly files: readonly ChangedFile[]
}

/**
 * QUAL PROCESSO RODA O CÓDIGO DE CADA CAMINHO.
 *
 * Os três diretórios de `apps/` são óbvios. As duas últimas linhas não são, e
 * elas são a diferença entre uma contagem honesta e uma que se deixa enganar
 * pelo layout do monorepo: a TABELA DE REAÇÕES de um serviço é código que
 * AQUELE serviço roda, mesmo morando num pacote compartilhado. Contar só
 * `apps/` diria que a Farmácia não mudou quando o gatilho dela mudou — e ela
 * tem de ser reconstruída e reimplantada do mesmo jeito.
 *
 * Pelo mesmo motivo, `packages/saga/orchestration/` é código do mediador: é o
 * subcaminho que só `apps/orchestrator` pode importar, e a regra
 * `only-the-orchestrator-knows-the-sequence` existe para manter isso verdade.
 */
const SERVICE_OF_PATH: readonly { readonly prefix: string; readonly service: string }[] = [
  { prefix: 'apps/ehr/', service: 'ehr' },
  { prefix: 'apps/pharmacy/', service: 'pharmacy' },
  { prefix: 'apps/orchestrator/', service: 'orchestrator' },
  { prefix: 'packages/saga/choreography/ehr-reactions.ts', service: 'ehr' },
  { prefix: 'packages/saga/choreography/pharmacy-reactions.ts', service: 'pharmacy' },
  { prefix: 'packages/saga/orchestration/', service: 'orchestrator' },
]

/**
 * A FIAÇÃO QUE JÁ EXISTIA. Mudar um destes é mexer em caminho que funcionava.
 *
 * `sequence.ts` está na lista pela orquestração e as duas tabelas de reação
 * pela coreografia — de propósito: a comparação só tem conteúdo se os dois
 * lados forem contados pela mesma régua.
 */
const EXISTING_WIRING: readonly string[] = [
  'packages/saga/orchestration/sequence.ts',
  'packages/saga/choreography/ehr-reactions.ts',
  'packages/saga/choreography/pharmacy-reactions.ts',
  'packages/contracts/src/events.ts',
  'apps/ehr/src/service.ts',
  'apps/pharmacy/src/service.ts',
]

function workspaceOf(path: string): string | null {
  const parts = path.split('/')
  if (parts.length < 2) return null
  if (parts[0] !== 'apps' && parts[0] !== 'packages') return null
  return `${parts[0]}/${parts[1]}`
}

/**
 * `git apply --numstat` — a contagem sai do PATCH, não de uma anotação.
 *
 * `--numstat` não toca no diretório de trabalho: ele lê o patch e imprime
 * `<adicionadas> <removidas> <caminho>`. O `--check` logo abaixo é o que
 * prova que o patch ainda corresponde a este commit.
 */
export function numstatOf(patch: string, directory = PATCH_DIRECTORY): readonly ChangedFile[] {
  const full = join(REPOSITORY_ROOT, directory, patch)
  const output = execFileSync('git', ['-C', REPOSITORY_ROOT, 'apply', '--numstat', full], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return output
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const [added, removed, path] = line.split('\t')
      if (added === undefined || removed === undefined || path === undefined) {
        throw new Error(`git apply --numstat produced a line this reader cannot parse: "${line}"`)
      }
      return {
        path,
        // Um arquivo binário sai como `-`. Nenhum destes patches tem binário, e
        // se um tiver, a conta precisa parar em vez de somar `NaN`.
        added: Number.parseInt(added, 10),
        removed: Number.parseInt(removed, 10),
      }
    })
}

export class PatchNoLongerApplies extends Error {
  constructor(patch: string, detail: string) {
    super(
      `${patch} no longer applies to this commit: ${detail}. The measurement was taken over a ` +
        'code base that has since moved, and a number measured over code that no longer exists ' +
        'is exactly the claim that survives in prose after it stopped being true.',
    )
    this.name = 'PatchNoLongerApplies'
  }
}

/** Prova que o patch ainda corresponde a este commit. Não altera nada. */
export function verifyApplies(patch: string, directory = PATCH_DIRECTORY): void {
  const full = join(REPOSITORY_ROOT, directory, patch)
  try {
    execFileSync('git', ['-C', REPOSITORY_ROOT, 'apply', '--check', full], { encoding: 'utf8' })
  } catch (error) {
    throw new PatchNoLongerApplies(patch, error instanceof Error ? error.message : String(error))
  }
}

export function costOf(patch: string, directory = PATCH_DIRECTORY): FifthStepCost {
  verifyApplies(patch, directory)
  const files = numstatOf(patch, directory)
  for (const file of files) {
    if (!Number.isInteger(file.added) || !Number.isInteger(file.removed)) {
      throw new Error(`${file.path} has no line count in ${patch}; a binary file is not a change`)
    }
  }
  const services = [
    ...new Set(
      files
        .map(
          (file) =>
            SERVICE_OF_PATH.find((entry) => file.path.startsWith(entry.prefix))?.service ?? null,
        )
        .filter((service): service is string => service !== null),
    ),
  ].sort()
  const workspaces = [
    ...new Set(
      files
        .map((file) => workspaceOf(file.path))
        .filter((workspace): workspace is string => workspace !== null),
    ),
  ].sort()
  return {
    servicesChangedToAddStep: services.length,
    servicesChanged: services,
    workspacesChanged: workspaces,
    filesChanged: files.length,
    linesAdded: files.reduce((total, file) => total + file.added, 0),
    linesRemoved: files.reduce((total, file) => total + file.removed, 0),
    existingWiringRewired: files
      .map((file) => file.path)
      .filter((path) => EXISTING_WIRING.includes(path))
      .sort(),
    files: [...files].sort((left, right) => left.path.localeCompare(right.path)),
  }
}
