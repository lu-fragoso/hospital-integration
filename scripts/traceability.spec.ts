// O guarda de rastreabilidade, rodando dentro do `yarn test` e portanto no CI.
//
// Quatro blocos, um por verificação, e cada um com a sua FALHA CONSTRUÍDA. Um
// guarda sem falha construída é decoração: este projeto já publicou um guarda
// que continuou verde depois que o comportamento guardado foi apagado, e uma
// regra de dependência que não podia disparar nunca.
//
// A regra mais importante deste arquivo é a última: a verificação online **tem
// de ter comparado alguma coisa**. "Não rodou" e "rodou e passou" nunca são o
// mesmo verde, e é por isso que há um pino literal no número de comparações.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  README_RULES,
  STATUSES,
  applyDerivation,
  checkDerivations,
  checkReadme,
  checkStructure,
  findMarkedLines,
  loadTraceability,
  resolvePath,
  siblingPathFor,
  splitPath,
  verifyAgainstSiblings,
  type Traceability,
} from './traceability.ts'

const REPOSITORY_ROOT = process.cwd()
const document = loadTraceability(REPOSITORY_ROOT)
const readme = readFileSync(join(REPOSITORY_ROOT, 'README.md'), 'utf8')

/**
 * Quantas decisões o arquivo tem hoje.
 *
 * Pino literal, e não `Object.keys(...).length > 0`: uma decisão que suma do
 * arquivo — apagada num merge, perdida num rebase — tem de ficar vermelha em
 * vez de passar como "nada a conferir". É o mesmo motivo do piso de âncoras do
 * guarda de prosa.
 */
const DECISIONS = [
  'domain.prescription',
  'frontend.integration-form',
  'measurement.latency',
  'persistence.logical-separation',
  'readmodel.cqrs',
  'saga.variant-comparison',
  'security.issuer-split',
  'security.policy-decision-point',
  'transport.exam-composed-view.graphql',
  'transport.exam-notification.websocket',
  'transport.patient-sync.rest',
  'transport.prescription.grpc',
]

/**
 * Quantas comparações numéricas a verificação online faz contra os artefatos
 * reais do irmão. Subiu de zero no commit em que ela passou a existir; sobe de
 * novo quando uma decisão nova citar número.
 */
const SIBLING_COMPARISONS = 13

describe('the file lists every decision, including the ones with nothing behind them', () => {
  it('has the pinned set of decisions', () => {
    expect(Object.keys(document.decisions).sort()).toEqual(DECISIONS)
  })

  it('includes a decision for every status the guard knows how to check', () => {
    // Um status cuja regra nunca dispara sobre dados reais é uma regra que não
    // se sabe se funciona. Os cinco existem no arquivo, e as regras dos quatro
    // que impõem texto no README são exercitadas abaixo com fixture negativa.
    const used = new Set(Object.values(document.decisions).map((decision) => decision.status))
    expect([...used].sort()).toEqual([...STATUSES].sort())
  })

  it('has the decisions with no measurement behind them, with the right status', () => {
    // O ponto do arquivo inteiro. Um `traceability.json` que lista só o que
    // tem lastro é propaganda.
    // A LINHA DA SAGA SAIU DE `unmeasured` NA FASE 2b, e o arquivo guarda o
    // que ela era. Deixá-la em "ainda não medido" depois de medida seria a
    // mentira simétrica da que este guarda existe para impedir.
    expect(document.decisions['saga.variant-comparison']?.status).toBe('measured-locally')
    expect(document.decisions['saga.variant-comparison']?.localArtifact).toBe(
      'benchmark/saga-debuggability/results.json',
    )
    expect(document.decisions['measurement.latency']?.status).toBe('unmeasured')
    expect(document.decisions['transport.patient-sync.rest']?.status).toBe('convention')
    expect(document.decisions['persistence.logical-separation']?.status).toBe('convention')
    expect(document.decisions['frontend.integration-form']?.status).toBe('pending-sibling')
  })

  it('records that the WebSocket row stopped being unmeasured, and why', () => {
    // O plano de 24/12 marcava esta linha como SEM LASTRO porque o Plano 4 do
    // lab irmão estava escrito e não executado. Ele foi executado desde então.
    // A mudança de status fica registrada no próprio arquivo em vez de
    // acontecer em silêncio.
    const websocket = document.decisions['transport.exam-notification.websocket'] as unknown as {
      supersedes?: { wasStatus: string }
    }
    expect(websocket.supersedes?.wasStatus).toBe('unmeasured')
  })
})

describe('1. structure: each status requires what makes it checkable', () => {
  it('finds no structural problem in the real file', () => {
    expect(checkStructure(document)).toEqual([])
  })

  it('CONSTRUCTED FAILURE: a measured decision without a sibling commit', () => {
    const broken: Traceability = {
      pinnedSiblings: {},
      decisions: {
        'x.y': {
          decision: 'x',
          status: 'measured',
          readmeMarker: 'traceability:x.y',
          value: 1,
          caveats: { a: { text: 'a', path: null, value: null } },
          sibling: { repo: 'nobody', artifact: 'r.json', path: 'a' },
        },
      },
    }
    expect(checkStructure(broken)).toContain(
      'decision "x.y": sibling "nobody" is not pinned in pinnedSiblings',
    )
  })

  it('CONSTRUCTED FAILURE: a measured decision with no caveat', () => {
    // A medição irmã publicou ressalva em todas as suas medições. Uma citação
    // sem a ressalva colada mente por omissão.
    const broken: Traceability = {
      pinnedSiblings: { s: { repository: 'r', commit: 'c' } },
      decisions: {
        'x.y': {
          decision: 'x',
          status: 'measured',
          readmeMarker: 'traceability:x.y',
          value: 1,
          sibling: { repo: 's', artifact: 'r.json', path: 'a' },
        },
      },
    }
    expect(checkStructure(broken)).toContain(
      'decision "x.y": status "measured" requires at least one caveat',
    )
  })

  it('CONSTRUCTED FAILURE: an unmeasured decision that carries a value anyway', () => {
    const broken: Traceability = {
      pinnedSiblings: {},
      decisions: {
        'x.y': {
          decision: 'x',
          status: 'unmeasured',
          readmeMarker: 'traceability:x.y',
          value: 3,
          plannedArtifact: 'benchmark/x/results.json',
        },
      },
    }
    expect(checkStructure(broken)).toContain('decision "x.y": status "unmeasured" must carry no value')
  })
})

describe('2. derivation: every published number that is computed is recomputed here', () => {
  it('recomputes each derived value from the measured one', () => {
    const check = checkDerivations(document)
    expect(check.problems).toEqual([])
    // Pino literal: hoje são dois (o 2,57x do payload cru e o 1,22x sob gzip).
    // Uma derivação que suma deixaria este bloco verde sem ter recomputado
    // nada, e "campo publicado derivado de lugar nenhum" é um defeito que este
    // projeto já cometeu duas vezes.
    expect(check.verified).toBe(2)
  })

  it('computes the inverse the way the README states it', () => {
    expect(applyDerivation(0.3892, { op: 'inverse', round: 2, value: 2.57 })).toBe(2.57)
    expect(applyDerivation(0.8229, { op: 'inverse', round: 2, value: 1.22 })).toBe(1.22)
  })

  it('CONSTRUCTED FAILURE: a derived value that does not come from its source', () => {
    const broken: Traceability = {
      pinnedSiblings: { s: { repository: 'r', commit: 'c' } },
      decisions: {
        'x.y': {
          decision: 'x',
          status: 'measured',
          readmeMarker: 'traceability:x.y',
          sibling: { repo: 's', artifact: 'r.json', path: 'a' },
          value: 0.5,
          derived: { timesSmaller: { op: 'inverse', round: 2, value: 10 } },
          caveats: { a: { text: 'a', path: null, value: null } },
        },
      },
    }
    const check = checkDerivations(broken)
    expect(check.verified).toBe(1)
    expect(check.problems[0]).toMatch(/derived "timesSmaller" says 10, but inverse of 0.5/)
  })
})

describe('3. the README line of each decision obeys the rule of its status', () => {
  it('finds no problem in the real README', () => {
    const check = checkReadme(document, readme)
    expect(check.problems).toEqual([])
    expect([...check.checkedIds].sort()).toEqual(DECISIONS)
  })

  it('marks each decision on exactly one line', () => {
    const marked = findMarkedLines(readme)
    expect(marked).toHaveLength(DECISIONS.length)
  })

  it('CONSTRUCTED FAILURE: an unmeasured decision whose line does not say "ainda não medido"', () => {
    // A regra que impede uma sessão futura de escrever "WebSocket, porque a
    // medição mostrou..." quando não mostrou. Ela precisa de falha construída
    // porque hoje nenhuma linha real a viola — e uma regra que nunca dispara é
    // uma regra que não se sabe se funciona.
    const problems = checkReadme(
      {
        pinnedSiblings: {},
        decisions: {
          'x.y': {
            decision: 'x',
            status: 'unmeasured',
            readmeMarker: 'traceability:x.y',
            plannedArtifact: 'benchmark/x/results.json',
          },
        },
      },
      '| algo | porque a medição mostrou | <!-- traceability:x.y --> |',
    ).problems
    expect(problems).toContain(
      'decision "x.y" is "unmeasured", so its README line must contain "ainda não medido"',
    )
  })

  it('CONSTRUCTED FAILURE: a convention line that cites a measurement', () => {
    const problems = checkReadme(
      {
        pinnedSiblings: {},
        decisions: {
          'x.y': { decision: 'x', status: 'convention', readmeMarker: 'traceability:x.y' },
        },
      },
      '| REST | <!-- traceability:x.y --> convenção, e foi medido no lab |',
    ).problems
    expect(problems).toContain(
      'decision "x.y" is "convention", so its README line must not contain "medido" — and it does',
    )
  })

  it('CONSTRUCTED FAILURE: a pending-sibling line that names the sibling or elects a winner', () => {
    const problems = checkReadme(
      {
        pinnedSiblings: {},
        decisions: {
          'x.y': {
            decision: 'x',
            status: 'pending-sibling',
            readmeMarker: 'traceability:x.y',
            sibling: { repo: 'micro-frontends-4-ways', artifact: null, path: null },
          },
        },
      },
      '| MFE | <!-- traceability:x.y --> a forma vencedora do micro-frontends-4-ways |',
    ).problems
    expect(problems).toContain(
      'decision "x.y" is "pending-sibling", so its README line must not contain "vencedora" — and it does',
    )
    expect(problems).toContain(
      'decision "x.y" is "pending-sibling", so its README line must not point at "micro-frontends-4-ways" as the source',
    )
  })

  it('CONSTRUCTED FAILURE: the gRPC line claiming latency', () => {
    // A correção nominal que a Fase 0 fez no README, com um guarda por trás
    // para que ela não volte na próxima sessão.
    const grpc = document.decisions['transport.prescription.grpc']
    expect(grpc?.forbiddenInReadmeLine).toContain('latência')
    const problems = checkReadme(
      { pinnedSiblings: document.pinnedSiblings, decisions: { 'transport.prescription.grpc': grpc! } },
      '| gRPC | baixa latência | <!-- traceability:transport.prescription.grpc --> `0.3892` <!-- hi:decisions[transport.prescription.grpc].value --> `0.8229` <!-- hi:decisions[transport.prescription.grpc].caveats.gzip.value -->|',
    ).problems
    expect(problems).toContain(
      'decision "transport.prescription.grpc" is "measured", so its README line must not contain "latência" — and it does',
    )
  })

  it('CONSTRUCTED FAILURE: a measured line that publishes the gain and drops the caveat', () => {
    const grpc = document.decisions['transport.prescription.grpc']
    const problems = checkReadme(
      { pinnedSiblings: document.pinnedSiblings, decisions: { 'transport.prescription.grpc': grpc! } },
      '| gRPC | <!-- traceability:transport.prescription.grpc --> `0.3892` <!-- hi:decisions[transport.prescription.grpc].value --> |',
    ).problems
    expect(problems.join('\n')).toMatch(/caveat "gzip" has a number: its README line must anchor it/)
  })

  it('CONSTRUCTED FAILURE: a decision with no line at all, and a line with no decision', () => {
    const orphanMarker = checkReadme(
      { pinnedSiblings: {}, decisions: {} },
      'x <!-- traceability:ghost -->',
    ).problems
    expect(orphanMarker).toContain(
      'the README marks "ghost", which is not a decision in traceability.json',
    )

    const missingLine = checkReadme(
      {
        pinnedSiblings: {},
        decisions: {
          'x.y': { decision: 'x', status: 'convention', readmeMarker: 'traceability:x.y' },
        },
      },
      'a README with no markers at all',
    ).problems
    expect(missingLine).toContain('decision "x.y" has no line in the README carrying its marker')
  })

  it('knows a rule for every status', () => {
    expect(Object.keys(README_RULES).sort()).toEqual([...STATUSES].sort())
  })
})

describe('4. online: the number is verified against the sibling artifact, not trusted', () => {
  const check = verifyAgainstSiblings(document, process.env)
  const required = process.env['REQUIRE_SIBLING_VERIFICATION'] === '1'

  it('names which siblings it could not reach, instead of staying quiet', () => {
    // "Não rodou" e "rodou e passou" nunca são o mesmo verde. No CI, o passo
    // que faz checkout do irmão liga REQUIRE_SIBLING_VERIFICATION=1 e esta
    // asserção vira obrigatória.
    if (required) {
      expect(check.skippedSiblings).toEqual([])
    }
    expect(Array.isArray(check.skippedSiblings)).toBe(true)
  })

  it('finds no divergence between the cited numbers and the real artifacts', () => {
    expect(check.problems).toEqual([])
  })

  it('actually compared the pinned number of values', () => {
    if (check.skippedSiblings.includes('api-styles-lab')) {
      // Sem o irmão em disco não há o que comparar; o pino só faz sentido
      // quando ele está. O teste acima é o que torna isso visível.
      expect(check.verified).toBe(0)
      return
    }
    expect(check.verified).toBe(SIBLING_COMPARISONS)
  })

  it('resolves the sibling by env var first, then by the neighbouring directory', () => {
    expect(siblingPathFor('api-styles-lab', { SIBLING_API_STYLES_LAB_PATH: '/tmp/x' })).toBe('/tmp/x')
  })
})

describe('path resolution, which is what both guards stand on', () => {
  it('splits dotted keys inside brackets without breaking them', () => {
    expect(splitPath('decisions[transport.prescription.grpc].value')).toEqual([
      'decisions',
      'transport.prescription.grpc',
      'value',
    ])
    expect(splitPath('scenarios[1].ratio')).toEqual(['scenarios', '1', 'ratio'])
  })

  it('reads an array index and an object key', () => {
    expect(resolvePath({ a: [{ b: 7 }] }, 'a[0].b')).toBe(7)
  })

  it('throws, naming the segment, when the path does not resolve', () => {
    expect(() => resolvePath({ a: 1 }, 'a.b')).toThrow(/not an object/)
    expect(() => resolvePath({ a: {} }, 'a.b')).toThrow(/there is no "b" there/)
    expect(() => resolvePath({ a: [] }, 'a[3]')).toThrow(/no index 3/)
  })
})
