// O guarda de origem do domínio, rodando dentro do `yarn test`.
//
// "O modelo produzido no `clean-vs-ddd` roda aqui" (§6.1) é uma afirmação sobre
// dois repositórios git independentes. Sem verificação, ela vira falsa na
// primeira correção feita de um lado só — e os dois repositórios passam a
// afirmar que têm o mesmo domínio tendo domínios diferentes.
//
// O bloco final é o que impede este arquivo de ser decoração: ele exige que a
// comparação byte a byte tenha de fato COMPARADO arquivos. Quando o irmão não
// está em disco, isso é dito em vez de ser confundido com verde — e o CI liga
// `REQUIRE_SIBLING_VERIFICATION=1` depois de fazer checkout dele.
import { describe, expect, it } from 'vitest'
import {
  DOMAIN_SOURCE_ROOT,
  MissingOrigin,
  checkDrift,
  checkHeaders,
  listSourceFiles,
  readPortedFile,
} from './domain-origin.ts'
import { loadTraceability } from './traceability.ts'

const REPOSITORY_ROOT = process.cwd()
const pinned = loadTraceability(REPOSITORY_ROOT).pinnedSiblings['clean-vs-ddd']
const { problems, files } = checkHeaders(REPOSITORY_ROOT)

/**
 * Quantos arquivos foram portados. Pino literal: um arquivo que suma do
 * `packages/domain/src` é uma parte do domínio que deixou de existir aqui, e
 * isso tem de ficar vermelho em vez de reduzir silenciosamente o que o guarda
 * confere.
 */
const PORTED_FILES = 32

describe('everything under packages/domain/src is ported, and says where from', () => {
  it('finds the pinned number of source files', () => {
    expect(listSourceFiles(REPOSITORY_ROOT)).toHaveLength(PORTED_FILES)
  })

  it('finds no header problem', () => {
    expect(problems).toEqual([])
    expect(files).toHaveLength(PORTED_FILES)
  })

  it('carries the same SHA in every file as docs/traceability.json pins', () => {
    expect(pinned?.commit).toMatch(/^[0-9a-f]{40}$/)
    for (const file of files) {
      expect(file.commit, file.local).toBe(pinned?.commit)
    }
  })

  it('names a sibling path under 02-ddd/domain for every file', () => {
    for (const file of files) {
      expect(file.sibling, file.local).toMatch(/^02-ddd\/domain\//)
    }
  })

  it('CONSTRUCTED FAILURE: a file written here instead of ported', () => {
    // O modo de falha que este guarda existe para impedir: alguém acrescenta
    // um arquivo em `packages/domain/src`, ele compila, os testes passam, e o
    // domínio deste repositório deixa de ser o do irmão sem nada avisar.
    expect(() => readPortedFile(REPOSITORY_ROOT, 'packages/domain/index.ts')).toThrow(MissingOrigin)
    expect(() => readPortedFile(REPOSITORY_ROOT, 'packages/domain/index.ts')).toThrow(
      new RegExp(`Everything under ${DOMAIN_SOURCE_ROOT} is ported`),
    )
  })
})

describe('the ported content matches the sibling, byte for byte', () => {
  const drift = checkDrift(REPOSITORY_ROOT, files, process.env)
  const required = process.env['REQUIRE_SIBLING_VERIFICATION'] === '1'

  it('says whether it could reach the sibling at all', () => {
    if (required) {
      expect(drift.siblingAvailable).toBe(true)
    }
    expect(typeof drift.siblingAvailable).toBe('boolean')
  })

  it('found no divergence', () => {
    expect(drift.problems).toEqual([])
  })

  it('actually compared every ported file when the sibling is on disk', () => {
    // Sem este pino, "zero divergências" seria compatível com "zero
    // comparações", que é o verde mais inútil que existe.
    expect(drift.compared).toBe(drift.siblingAvailable ? PORTED_FILES : 0)
  })
})
