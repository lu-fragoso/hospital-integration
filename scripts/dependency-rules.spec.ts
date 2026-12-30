// O guarda da regra de dependência: cada regra declarada tem uma fixture que a
// derruba, e a contagem das duas coisas é igual.
//
// Isto existe por causa do ponto cego que o repositório irmão encontrou DENTRO
// da própria configuração dele: **um conjunto de regras que não proíbe nada
// passa 100% e sempre vai passar.** `yarn lint:deps` verde não distingue "a
// arquitetura está correta" de "a regra está quebrada", e é exatamente a
// mesma classe de falha que o parente deste repositório listou como "uma regra
// de dependência que nunca poderia disparar".
//
// O teste `keeps node_modules in the graph` é o que impede a volta do defeito
// específico que custou uma rodada lá: `exclude: node_modules` apaga os
// pacotes do grafo, e com isso `domain-is-pure` não teria como disparar nunca.
import { describe, expect, it } from 'vitest'
import {
  FIXTURE_ROOT,
  cruiseDirectory,
  declaredRuleNames,
  listNegativeFixtures,
  violatedRuleNames,
  type CruiseOutcome,
} from './dependency-rules.ts'

const REPOSITORY_ROOT = process.cwd()

/**
 * As regras declaradas, por extenso. Pino literal e não derivado: o conjunto
 * de regras é o contrato arquitetural do workspace, e acrescentar ou remover
 * uma é um ato deliberado que tem de aparecer num diff de teste.
 */
const DECLARED_RULES = [
  'compensation-specs-do-not-use-the-in-process-bus',
  'contracts-are-the-floor',
  'domain-is-pure',
  'messaging-does-not-know-the-domain',
  'nothing-imports-the-fixtures',
  // A regra da Fase 3b: o par de chaves do emissor local é fixture declarada
  // e o CI falha se código de produção a alcançar. Ver `.dependency-cruiser.js`.
  'nothing-outside-tests-uses-the-test-issuer',
  'only-the-orchestrator-knows-the-sequence',
  'persistence-does-not-define-the-domain',
  'services-do-not-import-each-other',
  'services-do-not-import-the-benchmark',
]

/**
 * O que cada fixture tem de produzir, em número.
 *
 * `modules` está pinado junto com `violations` de propósito: uma fixture cujo
 * arquivo parou de ser lido — renomeado, com erro de sintaxe, fora do alcance
 * do extrator — produziria zero violações E zero módulos, e sem o pino de
 * módulos a falha apareceria como "a regra não disparou" em vez de "a fixture
 * sumiu". São diagnósticos diferentes.
 */
const EXPECTED: Readonly<Record<string, { modules: number; violations: number }>> = {
  'compensation-specs-do-not-use-the-in-process-bus': { modules: 2, violations: 1 },
  'contracts-are-the-floor': { modules: 2, violations: 1 },
  'domain-is-pure': { modules: 2, violations: 1 },
  'messaging-does-not-know-the-domain': { modules: 2, violations: 1 },
  'nothing-imports-the-fixtures': { modules: 2, violations: 1 },
  'nothing-outside-tests-uses-the-test-issuer': { modules: 2, violations: 1 },
  'only-the-orchestrator-knows-the-sequence': { modules: 2, violations: 1 },
  'persistence-does-not-define-the-domain': { modules: 2, violations: 1 },
  'services-do-not-import-each-other': { modules: 2, violations: 1 },
  'services-do-not-import-the-benchmark': { modules: 2, violations: 1 },
}

describe('every declared rule has a fixture that trips it', () => {
  it('declares the pinned set of rules', () => {
    expect(declaredRuleNames(REPOSITORY_ROOT)).toEqual(DECLARED_RULES)
  })

  it('has one fixture directory per rule, named after it', () => {
    // Uma regra sem fixture é uma regra que ninguém sabe se dispara.
    expect(listNegativeFixtures(REPOSITORY_ROOT)).toEqual(DECLARED_RULES)
  })

  for (const rule of DECLARED_RULES) {
    it(`goes red on the fixture for ${rule}`, () => {
      const outcome: CruiseOutcome = cruiseDirectory(`${FIXTURE_ROOT}/${rule}`, REPOSITORY_ROOT)
      const expected = EXPECTED[rule]
      expect(outcome.modules).toHaveLength(expected?.modules ?? -1)
      expect(outcome.violations).toHaveLength(expected?.violations ?? -1)
      expect(violatedRuleNames(outcome)).toEqual([rule])
    })
  }
})

describe('the repository itself obeys its own rules', () => {
  const outcome = cruiseDirectory('.', REPOSITORY_ROOT)

  it('has no violation', () => {
    expect(outcome.violations).toEqual([])
  })

  it('cruised a real graph, not an empty one', () => {
    // Zero violações sobre zero módulos é o verde mais inútil que existe.
    expect(outcome.modules.length).toBeGreaterThan(40)
  })

  it('resolves every import it finds, because an unresolved edge is not in the graph', () => {
    // O DEFEITO QUE ESTE TESTE EXISTE PARA IMPEDIR foi encontrado rodando uma
    // mutação na Fase 2. O resolvedor do `dependency-cruiser` NÃO lê o campo
    // `exports` do `package.json`; o import `@hospital/messaging/in-process`
    // apontava para `src/in-process-broker.ts` por `exports` e ficava sem
    // resolver. Sem aresta no grafo, a regra
    // `compensation-specs-do-not-use-the-in-process-bus` passava verde SOBRE A
    // VIOLAÇÃO — uma regra que não pode disparar, que é a pior coisa que este
    // repositório sabe produzir.
    //
    // A correção foi estrutural (o alvo virou um diretório com índice, que o
    // resolvedor acha por caminho) e este guarda impede a volta: qualquer
    // import que não resolva fica vermelho aqui, nomeando os dois lados.
    expect(outcome.unresolved).toEqual([])
  })

  it('keeps node_modules in the graph', () => {
    // `exclude` apagaria os pacotes do grafo e `domain-is-pure` deixaria de
    // poder disparar — foi esse exato defeito que o repositório irmão
    // encontrou dentro da própria configuração. `doNotFollow` mantém a aresta.
    expect(outcome.modules.some((module) => module.includes('node_modules/pg'))).toBe(true)
  })
})
