// O GUARDA DE VERSÃO UNIFORME DE DEPENDÊNCIA.
//
// A §7.7 lista dois ganhos do monorepo. O segundo é "versão uniforme de
// dependências de terceiros entre os pacotes" — e, escrito num README, isso é
// uma afirmação sobre um estado que ninguém verifica. Deriva de versão não
// acontece num commit; acontece em seis meses, quando um pacote pede
// `pg@^8.23` e outro `pg@^9`, os dois instalam, os dois compilam, e o tipo que
// atravessa a fronteira entre eles deixa de ser o mesmo tipo.
//
// O guarda é pequeno de propósito: varre todo `package.json` do workspace e
// falha se a MESMA dependência aparecer com DUAS faixas diferentes.
//
// ───────────────────────────────────────────────────────────────────────────
// VERDE NUM WORKSPACE VAZIO É DE GRAÇA, e por isso há três mecanismos aqui que
// não são o guarda em si:
//
//   1. `MINIMUM_MANIFESTS` — um piso literal. Se a varredura parar de encontrar
//      os `package.json` (um diretório renomeado, uma glob que deixou de
//      casar), ela devolve zero conflitos e fica verde sem ter lido nada. Esse
//      é o pior verde que existe, e este número é o que o transforma em
//      vermelho.
//   2. A FIXTURE NEGATIVA em `scripts/fixtures/dependency-versions/` — dois
//      manifestos que declaram a mesma dependência em versões diferentes, de
//      propósito, e sobre os quais o guarda TEM de falhar. Um guarda sem falha
//      construída é decoração, e este projeto já publicou um guarda que
//      continuou verde depois que o comportamento guardado foi apagado.
//   3. EXCEÇÃO OCIOSA É VIOLAÇÃO. A lista de exceções existe (a §7.7 pede que
//      ela seja explícita e justificada), e uma exceção que não suprime nada
//      fica vermelha em vez de ficar no arquivo para sempre. Sem isso, a lista
//      viraria o lugar onde se põe qualquer coisa que incomoda, e o guarda
//      ficaria verde por não ter mais nada para dizer.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Onde um `package.json` de workspace pode estar. É a mesma lista que o campo
 * `workspaces` do `package.json` da raiz declara, e `dependency-versions.spec.ts` assere
 * que as duas concordam — duas listas que podem divergir é como um pacote novo
 * deixa de ser varrido sem ninguém notar.
 */
export const WORKSPACE_DIRECTORIES = ['apps', 'packages', 'frontend'] as const

/** As seções que contam. `peerDependencies` fica de fora: ela é uma exigência sobre o consumidor, não uma versão instalada aqui. */
export const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const

export interface Manifest {
  /** Caminho relativo à raiz do repositório, com `/`. */
  readonly path: string
  readonly dependencies: ReadonlyMap<string, string>
}

export interface DependencyException {
  readonly dependency: string
  /** Por que duas versões são aceitáveis. Vazio não é justificativa. */
  readonly reason: string
}

/**
 * A lista de exceções, hoje vazia — e vazia é o estado correto: não há uma
 * única dependência neste workspace que precise de duas versões.
 *
 * Quando a primeira aparecer, ela entra aqui COM A RAZÃO, e `findStale`
 * garante que ela saia quando deixar de ser necessária.
 */
export const EXCEPTIONS: readonly DependencyException[] = []

/**
 * Lê um `package.json` qualquer. Exportado porque as fixtures negativas vivem
 * fora dos diretórios de workspace de propósito — se estivessem dentro, o Yarn
 * tentaria instalá-las e o guarda as leria como se fossem pacotes de verdade,
 * que é o oposto do que uma fixture é.
 */
export function readManifest(root: string, relativePath: string): Manifest {
  const parsed = JSON.parse(readFileSync(join(root, relativePath), 'utf8')) as Record<
    string,
    unknown
  >
  const dependencies = new Map<string, string>()
  for (const section of DEPENDENCY_SECTIONS) {
    const entries = parsed[section]
    if (entries === undefined || entries === null || typeof entries !== 'object') continue
    for (const [name, range] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof range !== 'string') continue
      const existing = dependencies.get(name)
      if (existing !== undefined && existing !== range) {
        // Mesmo manifesto, duas seções, duas faixas. Raro e real: acontece
        // quando alguém move um pacote de `dependencies` para
        // `devDependencies` e esquece a linha antiga.
        throw new Error(
          `${relativePath} declares ${name} twice, as "${existing}" and as "${range}"`,
        )
      }
      dependencies.set(name, range)
    }
  }
  return { path: relativePath, dependencies }
}

/** Todo `package.json` do workspace: o da raiz e o de cada pacote. */
export function readWorkspaceManifests(root: string): readonly Manifest[] {
  const manifests: Manifest[] = [readManifest(root, 'package.json')]
  for (const directory of WORKSPACE_DIRECTORIES) {
    let entries: readonly string[]
    try {
      entries = readdirSync(join(root, directory))
    } catch {
      // Um diretório de workspace que ainda não existe (`apps/`, `frontend/`
      // na Fase 0) não é erro. O piso de `MINIMUM_MANIFESTS` é o que impede
      // que ESTE caminho silencioso esconda um diretório que sumiu.
      continue
    }
    for (const entry of [...entries].sort()) {
      const packagePath = join(directory, entry, 'package.json')
      try {
        if (!statSync(join(root, packagePath)).isFile()) continue
      } catch {
        continue
      }
      manifests.push(readManifest(root, packagePath.split('\\').join('/')))
    }
  }
  return manifests
}

export interface VersionConflict {
  readonly dependency: string
  /** Faixa -> manifestos que a declaram, ordenado para a mensagem ser estável. */
  readonly declarations: readonly { readonly range: string; readonly manifests: readonly string[] }[]
}

export function findConflicts(
  manifests: readonly Manifest[],
  exceptions: readonly DependencyException[] = EXCEPTIONS,
): readonly VersionConflict[] {
  const excepted = new Set(exceptions.map((exception) => exception.dependency))
  const byDependency = new Map<string, Map<string, string[]>>()
  for (const manifest of manifests) {
    for (const [name, range] of manifest.dependencies) {
      const ranges = byDependency.get(name) ?? new Map<string, string[]>()
      const holders = ranges.get(range) ?? []
      holders.push(manifest.path)
      ranges.set(range, holders)
      byDependency.set(name, ranges)
    }
  }
  const conflicts: VersionConflict[] = []
  for (const [dependency, ranges] of [...byDependency].sort(([a], [b]) => a.localeCompare(b))) {
    if (ranges.size < 2 || excepted.has(dependency)) continue
    conflicts.push({
      dependency,
      declarations: [...ranges]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([range, holders]) => ({ range, manifests: [...holders].sort() })),
    })
  }
  return conflicts
}

/** Exceções que não suprimem nada hoje. Elas são violações, não sobras. */
export function findStaleExceptions(
  manifests: readonly Manifest[],
  exceptions: readonly DependencyException[] = EXCEPTIONS,
): readonly DependencyException[] {
  const withoutExceptions = findConflicts(manifests, [])
  const conflicting = new Set(withoutExceptions.map((conflict) => conflict.dependency))
  return exceptions.filter((exception) => !conflicting.has(exception.dependency))
}

export function describeConflict(conflict: VersionConflict): string {
  const parts = conflict.declarations.map(
    (declaration) => `${declaration.range} in ${declaration.manifests.join(', ')}`,
  )
  return `${conflict.dependency}: ${parts.join(' | ')}`
}
