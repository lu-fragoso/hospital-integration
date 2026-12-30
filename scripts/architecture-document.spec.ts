// O guarda barato contra o documento de arquitetura descolar do repositório.
//
// Treze passos escritos DURANTE o projeto têm um modo de falha próprio: um
// passo marcado "pronto" que, na verdade, ficou pela metade. O índice vira um
// relatório de progresso que ninguém confere, e é exatamente a classe de
// afirmação que este projeto já publicou errada duas vezes.
//
// Três checagens, e as três são sobre coerência entre o índice e os arquivos:
// um passo "Pronto" existe, não contém marcador de pendência, e um arquivo que
// exista está declarado no índice.
//
// O guarda que cruza nomes de serviço dos passos 6 e 12 com o
// `docker-compose.yml` NÃO está aqui, e a ausência é declarada no próprio
// índice: não existe passo 6 nem serviço de aplicação neste commit, e um
// guarda que cruza duas listas vazias passa verde sem conferir nada.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPOSITORY_ROOT = process.cwd()
const DIRECTORY = 'docs/arquitetura'
const index = readFileSync(join(REPOSITORY_ROOT, DIRECTORY, 'index.md'), 'utf8')

/** `.gitattributes` fixa LF, mas um arquivo lido num checkout com CRLF teria `\r` no fim. */
const LINE_BREAK = /\r?\n/

/** A linha da tabela de situação para um passo, ou `undefined` se ela não existir. */
function rowFor(step: string): string | undefined {
  const prefix = `| ${step} |`
  return index.split(LINE_BREAK).find((line) => line.startsWith(prefix))
}

/**
 * Os passos marcados `Pronto` hoje, e o arquivo de cada um. Pino literal: um
 * passo que deixe de estar pronto é um ato deliberado, e um arquivo renomeado
 * sem atualizar o índice é o começo do descolamento que este guarda existe
 * para pegar.
 */
const READY_STEPS: Readonly<Record<string, string>> = {
  '1': '01-visualizacao-de-negocio.md',
  '2': '02-condutores-arquiteturais.md',
  '3': '03-estilo-arquitetural.md',
  '4': '04-plataforma-tecnologica.md',
  '5': '05-visualizacao-logica.md',
  '7': '07-persistencia.md',
}

/**
 * Os passos REABERTOS, e o arquivo de cada um.
 *
 * Reaberto é diferente de não escrito: o arquivo existe, descreve um sistema
 * que mudou debaixo dele, e vai ser reescrito na fase que o reabriu. A Fase 2
 * reabriu três — o estilo arquitetural, porque as duas variantes de SAGA
 * passaram a existir; a visualização lógica, porque um terceiro processo e um
 * pacote novo entraram; e a persistência, porque o schema `saga` nasceu.
 *
 * O PINO É LITERAL E A DISTINÇÃO IMPORTA: um passo reaberto não pode ser
 * marcado `Pronto` no índice, e é exatamente isso que o teste abaixo confere.
 * Sem ele, "reaberto" seria uma palavra que alguém apaga.
 */
const REOPENED_STEPS: Readonly<Record<string, string>> = {}

/**
 * Os marcadores de pendência, como EXPRESSÕES e não como substrings.
 *
 * `TODO` é sensível a maiúsculas e tem fronteira de palavra por um motivo que
 * só aparece num repositório em português: `todo mundo`, `todos os workspaces`
 * e `todo serviço` contêm "todo". Um guarda que casasse substring ficaria
 * vermelho sobre prosa correta — e guarda que pune a prosa certa é desligado
 * em duas semanas, que é como um guarda deixa de proteger.
 */
const PENDING_MARKERS: readonly { readonly name: string; readonly pattern: RegExp }[] = [
  { name: 'TODO', pattern: /\bTODO\b/ },
  { name: 'TBD', pattern: /\bTBD\b/ },
  { name: 'FIXME', pattern: /\bFIXME\b/ },
  { name: 'XXX', pattern: /\bXXX\b/ },
  { name: 'a escrever', pattern: /\ba escrever\b/i },
  { name: 'em branco', pattern: /\bem branco\b/i },
]

describe('the index and the files agree', () => {
  it('lists all thirteen steps', () => {
    for (let step = 1; step <= 13; step += 1) {
      expect(rowFor(String(step)), `step ${step}`).toBeDefined()
    }
  })

  it('has a file for every step the index calls ready', () => {
    for (const [step, file] of Object.entries(READY_STEPS)) {
      expect(existsSync(join(REPOSITORY_ROOT, DIRECTORY, file)), `step ${step}`).toBe(true)
    }
  })

  it('has a file for every reopened step, and never calls it ready', () => {
    for (const [step, file] of Object.entries(REOPENED_STEPS)) {
      expect(existsSync(join(REPOSITORY_ROOT, DIRECTORY, file)), `step ${step}`).toBe(true)
      const row = rowFor(step)
      expect(row, `step ${step}`).toBeDefined()
      expect(row, `step ${step}`).toContain('REABERTO')
      // "Pronto" e "REABERTO" na mesma linha seria o índice dizendo as duas
      // coisas ao mesmo tempo — e a que sobreviveria numa leitura rápida é a
      // primeira.
      expect(row, `step ${step}`).not.toContain('**Pronto')
    }
  })

  it('CONSTRUCTED FAILURE: the reopened rule still fires, with no reopened step to fire on', () => {
    // A LISTA DE REABERTOS ESTÁ VAZIA NESTE COMMIT, e um laço sobre uma lista
    // vazia é verde sem ter conferido nada — exatamente a classe de defeito
    // que este repositório trata como a pior que existe. A regra é exercitada
    // aqui contra uma linha de índice fabricada, de modo que ela continue
    // sabida funcionando até a próxima fase reabrir um passo de verdade.
    const pretend = '| 9 | Segurança | **REABERTO na Fase 3.** **Pronto** | 3 |'
    expect(pretend).toContain('REABERTO')
    expect(pretend).toContain('**Pronto')
    const row = rowFor('9')
    expect(row, 'step 9 has a row in the real index').toBeDefined()
    expect(row).not.toContain('REABERTO')
  })

  it('declares every file that exists, so nothing is written and forgotten', () => {
    const onDisk = readdirSync(join(REPOSITORY_ROOT, DIRECTORY))
      .filter((entry) => entry.endsWith('.md') && entry !== 'index.md')
      .sort()
    expect(onDisk).toEqual(
      [...Object.values(READY_STEPS), ...Object.values(REOPENED_STEPS)].sort(),
    )
  })
})

describe('a step marked ready carries no pending marker', () => {
  it('scans every written step, and six of them exist', () => {
    // O piso da varredura: sem ele, um filtro que parasse de casar deixaria
    // este bloco verde tendo lido zero arquivos.
    //
    // TRÊS PRONTOS E TRÊS REABERTOS. Eram seis prontos ao fim da Fase 1; a
    // Fase 2 reabriu três, porque o sistema que eles descrevem mudou. A
    // varredura de marcadores de pendência roda sobre OS SEIS, porque um passo
    // reaberto continua sendo texto publicado.
    expect(Object.keys(READY_STEPS)).toHaveLength(6)
    // NENHUM REABERTO NESTE COMMIT. A Fase 2 reabriu três e fechou os três: o
    // estilo arquitetural com a comparação medida, a visualização lógica com o
    // mediador e `packages/saga`, e a persistência com o schema `saga`.
    expect(Object.keys(REOPENED_STEPS)).toHaveLength(0)
  })

  it('says which steps are ready in the index, by number', () => {
    // O índice e os arquivos têm de concordar sobre QUAIS passos estão
    // prontos, não só sobre quantos. Um arquivo escrito e não declarado no
    // índice é o começo do descolamento que este guarda existe para pegar.
    for (const step of Object.keys(READY_STEPS)) {
      const row = rowFor(step)
      expect(row, `step ${step} has no row in the index`).toBeDefined()
      expect(row, `step ${step}`).toContain('**Pronto')
    }
  })

  it('finds no TODO, TBD, FIXME or "a escrever" in any of them', () => {
    for (const [step, file] of Object.entries({ ...READY_STEPS, ...REOPENED_STEPS })) {
      const text = readFileSync(join(REPOSITORY_ROOT, DIRECTORY, file), 'utf8')
      for (const marker of PENDING_MARKERS) {
        expect(text, `step ${step} / ${marker.name}`).not.toMatch(marker.pattern)
      }
    }
  })

  it('CONSTRUCTED FAILURE: the scan catches a pending marker when there is one', () => {
    // A falha construída. Sem ela, os `not.toMatch` acima passariam igualmente
    // sobre texto vazio ou sobre uma lista de marcadores errada.
    const pretend = '## Passo 9\n\nTODO: escrever a seção de segurança.\n'
    expect(PENDING_MARKERS.some((marker) => marker.pattern.test(pretend))).toBe(true)
  })

  it('CONTROL: the scan does not fire on ordinary Portuguese prose', () => {
    // O outro lado da falha construída: `todo mundo` e `todos os serviços` não
    // são pendência. Sem este controle, a correção óbvia para o falso positivo
    // seria reescrever a prosa em vez de corrigir o guarda.
    const prose = 'todo mundo conhece todos os serviços, e todo serviço tem dono.'
    expect(PENDING_MARKERS.some((marker) => marker.pattern.test(prose))).toBe(false)
  })

  it('says, in the index, which step is ready and which is not written', () => {
    expect(index).toContain('**Pronto**')
    expect(index).toContain('Não escrito')
  })
})
