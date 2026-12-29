// OS DOIS GANHOS QUE A §7.7 ATRIBUI AO MONOREPO, conferidos em vez de
// afirmados.
//
// O segundo ganho — versão uniforme de dependência — já tinha guarda desde a
// Fase 0 (`scripts/dependency-versions.spec.ts`), com fixture negativa.
//
// O PRIMEIRO não tinha, e não podia ter: ele é "alterar um contrato
// compartilhado e os consumidores no mesmo commit", e até a Fase 1 não havia
// consumidor. O README passou a citar um COMMIT REAL, e um commit citado na
// prosa é exatamente onde o `git diff --exit-code` não alcança — é assim que
// uma afirmação errada sobrevive. Este arquivo tira a citação da prosa e a
// confere contra a história do git.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPOSITORY_ROOT = process.cwd()
const readme = readFileSync(join(REPOSITORY_ROOT, 'README.md'), 'utf8')

/**
 * A âncora que marca a citação no README.
 *
 * Um marcador invisível, como os do guarda de rastreabilidade: ele sobrevive a
 * uma reescrita do parágrafo, e procurar "algum SHA no texto" encontraria
 * qualquer outro que aparecesse depois.
 */
const CITATION = /<!--\s*monorepo:contract-change\s*-->\s*`([0-9a-f]{40})`/

/**
 * Os arquivos que o commit TEM de ter tocado para a citação significar o que
 * ela diz: o contrato e os dois lados dele.
 */
const MUST_TOUCH = [
  'packages/contracts/proto/pharmacy.proto',
  'apps/pharmacy/src/grpc-server.ts',
  'apps/ehr/src/pharmacy-client.ts',
] as const

function filesChangedIn(commit: string): readonly string[] {
  return execFileSync('git', ['show', '--name-only', '--format=', commit], {
    cwd: REPOSITORY_ROOT,
    encoding: 'utf8',
  })
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort()
}

describe('the first gain: a contract and its consumers changed in one commit', () => {
  const match = CITATION.exec(readme)

  it('is cited in the README by a full commit hash', () => {
    // Hash COMPLETO e não abreviado: um prefixo curto pode passar a ser
    // ambíguo quando o repositório cresce, e a citação deixaria de resolver
    // sem ninguém ter mexido nela.
    expect(match, 'the README does not carry the monorepo:contract-change citation').not.toBeNull()
  })

  it('cites a commit that exists in this repository', () => {
    const commit = match?.[1] ?? ''
    expect(() =>
      execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { cwd: REPOSITORY_ROOT }),
    ).not.toThrow()
  })

  it('cites a commit that touched the contract AND both of its consumers', () => {
    // É a asserção que vale. Um commit que mudasse só o `.proto` provaria o
    // contrário do que a frase alega: que dá para mudar o contrato sozinho.
    const changed = filesChangedIn(match?.[1] ?? '')
    for (const file of MUST_TOUCH) {
      expect(changed, file).toContain(file)
    }
  })

  it('CONSTRUCTED FAILURE: a commit that is not in the history is refused', () => {
    // Sem isto, os dois testes acima passariam igualmente se `cat-file`
    // aceitasse qualquer coisa.
    expect(() =>
      execFileSync(
        'git',
        ['cat-file', '-e', '0000000000000000000000000000000000000000^{commit}'],
        { cwd: REPOSITORY_ROOT, stdio: 'pipe' },
      ),
    ).toThrow()
  })

  it('CONTROL: a commit that touched only the contract would not satisfy the claim', () => {
    // O outro lado: a verificação acima tem de conseguir dizer NÃO. Aqui ela
    // roda sobre uma lista de arquivos que não inclui os consumidores.
    const pretend = ['packages/contracts/proto/pharmacy.proto']
    expect(MUST_TOUCH.filter((file) => !pretend.includes(file))).toEqual([
      'apps/pharmacy/src/grpc-server.ts',
      'apps/ehr/src/pharmacy-client.ts',
    ])
  })
})

describe('the second gain is guarded elsewhere, and the README says where', () => {
  it('points at the script that scans every manifest', () => {
    expect(readme).toContain('yarn check:dependency-versions')
  })
})
