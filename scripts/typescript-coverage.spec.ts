// O GUARDA QUE A FASE 1 DESCOBRIU PRECISAR.
//
// `yarn build` é um `tsc --noEmit` só, na raiz, sobre todos os workspaces — é
// isso que faz o primeiro ganho do monorepo ("mudar um contrato e os
// consumidores no mesmo commit") ser verificado de graça. Mas ele só enxerga o
// que o `include` do `tsconfig.json` lista, e o `include` foi escrito na Fase
// 0, quando `apps/` e `benchmark/` não existiam.
//
// O RESULTADO: os dois serviços inteiros foram escritos, e o `yarn build`
// passou verde sem ter lido uma linha deles. Foi descoberto acrescentando um
// `const x: number = 'texto'` a um arquivo de serviço e vendo o build
// continuar limpo. Quando `apps/**` entrou no `include`, apareceu um erro de
// verdade (`TS4115`, uma propriedade de parâmetro `cause` sobrescrevendo a de
// `Error`) que estava lá desde que o arquivo foi escrito.
//
// É o mesmo modo de falha que todos os outros guardas deste repositório pinam
// com piso literal: VERDE SOBRE ZERO ARQUIVOS. Este é o guarda que o impede no
// compilador.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPOSITORY_ROOT = process.cwd()

/**
 * O `tsconfig.json` tem comentários — ele é JSONC. `JSON.parse` recusaria, e
 * tirar os comentários do arquivo para o teste poder lê-lo seria sacrificar a
 * explicação pelo guarda.
 *
 * O LEITOR É UM VARREDOR DE CARACTERES e não um par de regex, e a razão está
 * na primeira versão deste arquivo: `"scripts/fixtures/**"` contém `/*`
 * DENTRO de uma cadeia, e um regex de comentário de bloco comia o resto do
 * arquivo. O teste ficou vermelho com uma lista de exclusão sem sentido — foi
 * o próprio guarda pegando o seu leitor.
 */
export function stripJsonComments(text: string): string {
  let output = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index] as string
    if (inString) {
      output += character
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') {
      inString = true
      output += character
      continue
    }
    if (character === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      output += '\n'
      continue
    }
    if (character === '/' && text[index + 1] === '*') {
      index += 2
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1
      index += 1
      continue
    }
    output += character
  }
  return output
}

function readJsonc(path: string): Record<string, unknown> {
  return JSON.parse(stripJsonComments(readFileSync(path, 'utf8'))) as Record<string, unknown>
}

const tsconfig = readJsonc(join(REPOSITORY_ROOT, 'tsconfig.json'))
const include = (tsconfig['include'] as string[] | undefined) ?? []
const rootManifest = JSON.parse(
  readFileSync(join(REPOSITORY_ROOT, 'package.json'), 'utf8'),
) as { workspaces: string[] }

/**
 * Todo diretório de primeiro nível que contém `.ts` e que não é gerado.
 *
 * Derivado do DISCO e não de uma lista: é justamente uma lista escrita à mão
 * que ficou para trás quando `apps/` nasceu.
 */
function directoriesWithTypeScript(): readonly string[] {
  const found: string[] = []
  for (const entry of readdirSync(REPOSITORY_ROOT).sort()) {
    if (entry.startsWith('.') || entry === 'node_modules' || entry === 'siblings') continue
    const absolute = join(REPOSITORY_ROOT, entry)
    if (!statSync(absolute).isDirectory()) continue
    if (containsTypeScript(absolute)) found.push(entry)
  }
  return found
}

function containsTypeScript(directory: string): boolean {
  for (const entry of readdirSync(directory)) {
    if (entry === 'node_modules') continue
    const child = join(directory, entry)
    if (statSync(child).isDirectory()) {
      if (containsTypeScript(child)) return true
      continue
    }
    if (child.endsWith('.ts')) return true
  }
  return false
}

describe('the compiler reads every directory that holds TypeScript', () => {
  it('finds a floor of directories, so a broken walk cannot pass green on nothing', () => {
    expect(directoriesWithTypeScript().length).toBeGreaterThanOrEqual(4)
  })

  it('covers each of them with an include pattern', () => {
    const uncovered = directoriesWithTypeScript().filter(
      (directory) => !include.includes(`${directory}/**/*`),
    )
    expect(uncovered).toEqual([])
  })

  it('covers every workspace directory the root package.json declares', () => {
    // `frontend/` ainda não existe em disco, e por isso não aparece na
    // varredura acima. Ele é declarado como workspace, e entra aqui para que
    // o primeiro arquivo dele já nasça dentro do compilador.
    const workspaceDirectories = rootManifest.workspaces.map((pattern) => pattern.replace('/*', ''))
    for (const directory of workspaceDirectories) {
      expect(include, directory).toContain(`${directory}/**/*`)
    }
  })

  it('CONSTRUCTED FAILURE: the check notices a directory that is not included', () => {
    // Sem isto, o teste acima passaria igualmente com uma varredura que
    // devolvesse lista vazia ou com um `include` que casasse tudo por acidente.
    const pretend = ['packages/**/*']
    expect(['apps', 'packages'].filter((entry) => !pretend.includes(`${entry}/**/*`))).toEqual([
      'apps',
    ])
  })

  it('CONSTRUCTED FAILURE: the JSONC reader does not eat a string that contains a comment marker', () => {
    // A falha que esta linha fecha é a que já aconteceu: `"scripts/fixtures/**"`
    // tem `/*` dentro de uma cadeia, e o leitor anterior comia o resto do
    // arquivo a partir dali.
    const jsonc = ['{"a": "x/**", /* c */ "b": 1 // fim', '}'].join('\n')
    expect(JSON.parse(stripJsonComments(jsonc))).toEqual({ a: 'x/**', b: 1 })
  })

  it('excludes the negative fixtures, and only them', () => {
    // As fixtures do `dependency-cruiser` violam a regra de dependência DE
    // PROPÓSITO. Se o `tsc` as lesse, o `yarn build` ficaria vermelho por causa
    // de código cuja função é ficar vermelho em outro lugar.
    expect(tsconfig['exclude']).toEqual([
      'scripts/fixtures/**',
      'node_modules',
      '**/node_modules',
    ])
  })
})
