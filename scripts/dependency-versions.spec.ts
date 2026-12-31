// O guarda de versão uniforme, rodando dentro do `yarn test` e portanto no CI.
//
// Três blocos, e nenhum deles é dispensável:
//
//   1. o workspace REAL, que hoje está uniforme — e um piso literal de
//      manifestos lidos, porque verde sobre zero arquivos é o pior verde que
//      existe;
//   2. a fixture CONFLITANTE, sobre a qual o guarda tem de falhar, nomeando as
//      duas faixas e os dois arquivos;
//   3. a fixture UNIFORME, que impede o bloco 2 de passar por um guarda que
//      reportasse conflito para qualquer dependência repetida.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DEPENDENCY_SECTIONS,
  WORKSPACE_DIRECTORIES,
  describeConflict,
  findConflicts,
  findStaleExceptions,
  readManifest,
  readWorkspaceManifests,
  type DependencyException,
} from './dependency-versions.ts'

const REPOSITORY_ROOT = process.cwd()
const FIXTURES = 'scripts/fixtures/dependency-versions'

/**
 * Quantos `package.json` a varredura tem de encontrar, no mínimo.
 *
 * Hoje são sete: a raiz, os dois serviços e os quatro pacotes. O número sobe
 * quando um pacote novo entrar, no mesmo commit — e é por isso que ele é um literal e não uma
 * contagem derivada da própria varredura, que concordaria consigo mesma mesmo
 * tendo lido nada.
 */
const MINIMUM_MANIFESTS = 7

const manifests = readWorkspaceManifests(REPOSITORY_ROOT)

describe('the scan reads what it says it reads', () => {
  it('finds at least the pinned number of workspace manifests', () => {
    expect(manifests.length).toBeGreaterThanOrEqual(MINIMUM_MANIFESTS)
  })

  it('finds the root and every package that exists today', () => {
    expect(manifests.map((manifest) => manifest.path)).toEqual([
      'package.json',
      'apps/ehr/package.json',
      'apps/gateway/package.json',
      'apps/laboratory/package.json',
      'apps/orchestrator/package.json',
      'apps/pharmacy/package.json',
      'apps/readmodel/package.json',
      'packages/contracts/package.json',
      'packages/domain/package.json',
      'packages/messaging/package.json',
      'packages/persistence/package.json',
      'packages/saga/package.json',
      'packages/security/package.json',
    ])
  })

  it('scans the same directories the root package.json declares as workspaces', () => {
    // Duas listas que podem divergir é como um pacote novo deixa de ser varrido
    // sem ninguém notar. Aqui elas são conferidas uma contra a outra.
    const root = JSON.parse(readFileSync(join(REPOSITORY_ROOT, 'package.json'), 'utf8')) as {
      workspaces: string[]
    }
    expect(root.workspaces.map((glob) => glob.replace(/\/\*$/, '')).sort()).toEqual(
      [...WORKSPACE_DIRECTORIES].sort(),
    )
  })

  it('reads every dependency section that installs something', () => {
    expect([...DEPENDENCY_SECTIONS]).toEqual([
      'dependencies',
      'devDependencies',
      'optionalDependencies',
    ])
  })
})

describe('the workspace is uniform today', () => {
  it('declares no dependency at two different ranges', () => {
    // A mensagem é construída antes da asserção para que uma falha diga QUAL
    // dependência, em QUE faixas e em QUE arquivos.
    expect(findConflicts(manifests).map(describeConflict)).toEqual([])
  })

  it('carries no idle exception', () => {
    // Exceção que não suprime nada é violação, não sobra. Sem isto a lista
    // viraria o lugar onde se põe qualquer coisa que incomoda.
    expect(findStaleExceptions(manifests).map((exception) => exception.dependency)).toEqual([])
  })
})

describe('the guard goes red on the fixture that drifts', () => {
  const conflicting = ['package-a', 'package-b'].map((name) =>
    readManifest(REPOSITORY_ROOT, `${FIXTURES}/conflicting/${name}/package.json`),
  )

  it('reads both fixture manifests', () => {
    // Se o caminho da fixture quebrasse, os dois testes seguintes comparariam
    // listas vazias e passariam verdes sem ter conferido nada.
    expect(conflicting).toHaveLength(2)
    expect(conflicting.map((manifest) => manifest.dependencies.get('pg'))).toEqual([
      '^8.23.1',
      '^8.0.0',
    ])
  })

  it('reports the drifted dependency, naming both ranges and both files', () => {
    const conflicts = findConflicts(conflicting, [])
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]?.dependency).toBe('pg')
    expect(describeConflict(conflicts[0]!)).toBe(
      `pg: ^8.0.0 in ${FIXTURES}/conflicting/package-b/package.json | ` +
        `^8.23.1 in ${FIXTURES}/conflicting/package-a/package.json`,
    )
  })

  it('does not report the dependency the two fixtures agree on', () => {
    // `vitest` aparece nos dois, na mesma faixa e em seções diferentes
    // (`dependencies` num, `devDependencies` no outro). Um guarda que
    // reportasse "aparece duas vezes" em vez de "aparece em duas versões"
    // falharia aqui.
    expect(findConflicts(conflicting, []).map((conflict) => conflict.dependency)).not.toContain(
      'vitest',
    )
  })

  it('an explicit exception suppresses it, and then becomes stale when the drift is gone', () => {
    const exception: DependencyException = {
      dependency: 'pg',
      reason: 'fixture: exercita o caminho da exceção, nunca uma exceção de verdade',
    }
    expect(findConflicts(conflicting, [exception])).toEqual([])
    expect(findStaleExceptions(conflicting, [exception])).toEqual([])

    // E sobre manifestos SEM deriva, a mesma exceção é reportada como ociosa.
    const uniform = ['package-a', 'package-b'].map((name) =>
      readManifest(REPOSITORY_ROOT, `${FIXTURES}/uniform/${name}/package.json`),
    )
    expect(findConflicts(uniform, [])).toEqual([])
    expect(findStaleExceptions(uniform, [exception])).toEqual([exception])
  })
})

describe('a manifest that contradicts itself is refused', () => {
  it('refuses the same dependency at two ranges inside one file', () => {
    // Acontece de verdade: alguém move um pacote de `dependencies` para
    // `devDependencies` e esquece a linha antiga. O arquivo instala, e as duas
    // faixas convivem dentro do mesmo pacote.
    expect(() =>
      readManifest(REPOSITORY_ROOT, `${FIXTURES}/self-contradicting/package.json`),
    ).toThrow(/declares pg twice/)
  })
})
