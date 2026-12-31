// O guarda de prosa, rodando dentro do `yarn test` e portanto no CI.
//
// Ele é a resposta a "prosa é onde o `git diff --exit-code` não alcança", que
// já custou duas afirmações erradas publicadas no repositório irmão. O
// `docs/traceability.json` é conferido contra o artefato do irmão; o README e
// os passos do documento de arquitetura não são, e um número pode envelhecer
// no texto sem que nada fique vermelho.
//
// TRÊS GUARDAS DO PRÓPRIO GUARDA, e sem eles ele é mais uma decoração verde:
//
//   1. divergência entre o que a prosa diz e o que a rastreabilidade diz;
//   2. caminho ancorado que NÃO resolve;
//   3. contagem de âncoras por arquivo, PINADA — porque um regex que parasse
//      de casar passaria verde varrendo zero âncora, que é a pior forma de
//      verde que existe.
//
// E a fixture negativa: `scripts/fixtures/prose/anchor-that-lies.md`, sobre a
// qual o guarda TEM que falhar.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  LOCAL_RESULTS,
  PROSE_FILES,
  anchorRoot,
  asProse,
  extractAnchors,
  findMismatches,
  readLocalResults,
  readProseFiles,
} from './prose-guard.ts'
import { loadTraceability } from './traceability.ts'

const REPOSITORY_ROOT = process.cwd()
const document = loadTraceability(REPOSITORY_ROOT)
const results = readLocalResults(REPOSITORY_ROOT)
const root = anchorRoot(document, results)
const proseFiles = readProseFiles(REPOSITORY_ROOT)
const anchors = proseFiles.flatMap((file) => extractAnchors(file.file, file.markdown))

/**
 * Quantas âncoras cada arquivo de prosa tem HOJE — contagem EXATA, não piso.
 *
 * Exata porque as duas direções importam. Para baixo: um regex que parasse de
 * casar devolveria zero divergências e ficaria verde sem conferir nada. Para
 * cima: uma âncora nova é um número novo publicado, e isso é um ato deliberado
 * que tem de aparecer num diff de teste.
 *
 * Os quatro arquivos com `0` não são omissão: eles não publicam número vindo
 * de medição. A LIMITAÇÃO declarada do guarda é essa mesma — um número escrito
 * SEM âncora passa intacto, e a mitigação é de redação, não de ferramenta.
 */
const ANCHORS_BY_FILE: Readonly<Record<string, number>> = {
  // 40 na Fase 4, contra 27 na Fase 3. A seção do custo virou a seção das
  // DUAS COLUNAS: a tabela ganhou a coluna do modelo de leitura e a linha do
  // ATRASO, que é o preço — uma comparação que publicasse só os ganhos seria
  // propaganda —, e a sequência problema → solução passou a citar os números
  // da solução em vez de prometê-los.
  'README.md': 40,
  // 49 na Fase 4, contra 21 na Fase 3 e 12 na Fase 1. O arquivo deixou de ser
  // só o custo: a tabela do topo publica as duas estratégias lado a lado, e
  // três seções novas — uma leitura, o atraso em eventos e o reprocessamento —
  // trazem os números da solução. O lado do PROBLEMA não encolheu: todas as
  // âncoras do fan-out continuam lá, porque ele continua executável.
  'benchmark/patient-history/README.md': 49,
  'benchmark/saga-debuggability/README.md': 25,
  // O ADR-002 é o arquivo mais denso em número do repositório, e isso é a
  // §6.6 funcionando: ele constrange a própria FORMA — toda afirmação
  // numérica resolve no artefato — e nunca o número.
  'docs/adr-002-orquestracao-ou-coreografia.md': 49,
  // OS DOIS ADRs DA FASE 3 NÃO PUBLICAM NÚMERO VINDO DE MEDIÇÃO, e os dois
  // zeros são o caso declarado da limitação deste guarda: eles argumentam
  // sobre decisões — lógico × físico, e qual `nodeLinker` — e as contas que
  // fazem são sobre gatilho e custo, não sobre artefato. O `42501` do ADR-003
  // é um código de erro do Postgres asserido por teste, não uma medição.
  'docs/adr-003-persistencia-logica-vs-fisica.md': 0,
  'docs/adr-004-yarn4-node-modules.md': 0,
  // O ADR-005 É O PRIMEIRO ADR DA FASE 3 EM DIANTE A PUBLICAR NÚMERO, e a
  // diferença não é de estilo: o ADR-003 e o ADR-004 argumentam sobre decisões
  // (lógico × físico, qual `nodeLinker`), e este decide sobre uma MEDIÇÃO. As
  // doze âncoras são as duas colunas lado a lado e o preço — atraso em
  // eventos, linhas zeradas no reprocessamento, conexões da faxina.
  'docs/adr-005-cqrs.md': 12,
  'docs/arquitetura/index.md': 0,
  'docs/arquitetura/01-visualizacao-de-negocio.md': 0,
  'docs/arquitetura/02-condutores-arquiteturais.md': 0,
  // O passo 3 fechou na Fase 2 e passou a publicar a comparação medida entre
  // as duas variantes. Quatro números, quatro âncoras.
  'docs/arquitetura/03-estilo-arquitetural.md': 4,
  'docs/arquitetura/04-plataforma-tecnologica.md': 0,
  'docs/arquitetura/05-visualizacao-logica.md': 0,
  'docs/arquitetura/06-topologia-fisica.md': 0,
  'docs/arquitetura/07-persistencia.md': 0,
  // Os três passos da Fase 3 publicam CONTAGENS DE SI MESMOS — 72 casas, 16
  // superfícies, 10 casos negativos — e nenhuma delas vem de `results.json`:
  // elas são propriedades do código, asseridas pelos próprios testes que as
  // enumeram, com piso literal pinado. Ancorá-las exigiria um artefato de
  // medição que não existe e que não teria pergunta.
  'docs/arquitetura/09-seguranca.md': 0,
  'docs/arquitetura/10-interoperabilidade.md': 0,
}

describe('the local artefacts are part of the anchor root', () => {
  it('knows the benchmarks by a literal list', () => {
    expect([...LOCAL_RESULTS]).toEqual(['patient-history', 'saga-debuggability'])
    expect(Object.keys(results)).toEqual(['patient-history', 'saga-debuggability'])
  })

  it('resolves an anchor into the local artefact, not only into the traceability file', () => {
    // Sem este teste, a metade `results` da raiz poderia estar vazia e os
    // testes de divergência passariam verdes por não acharem o caminho —
    // `findMismatches` lançaria, e um `expect(...).toEqual([])` sobre zero
    // âncoras continuaria verde.
    expect(
      findMismatches(
        [
          {
            file: 'x.md',
            written: '42501',
            path: 'results[patient-history].deniedJoin.sqlstate',
          },
        ],
        root,
      ),
    ).toEqual([])
  })
})

describe('the prose guard scans what it says it scans', () => {
  it('knows the prose files by a literal list, not a glob', () => {
    // Uma glob que deixasse de casar por causa de um rename passaria verde
    // varrendo nada.
    expect([...PROSE_FILES]).toEqual(Object.keys(ANCHORS_BY_FILE))
    expect(proseFiles.map((file) => file.file)).toEqual([...PROSE_FILES])
  })

  it('finds exactly the pinned number of anchors in each file', () => {
    const counted = Object.fromEntries(
      proseFiles.map((file) => [file.file, extractAnchors(file.file, file.markdown).length]),
    )
    expect(counted).toEqual(ANCHORS_BY_FILE)
  })

  it('reads every prose file as non-empty text', () => {
    for (const file of proseFiles) {
      expect(file.markdown.length, file.file).toBeGreaterThan(200)
    }
  })
})

describe('every anchored number matches the traceability file', () => {
  it('finds no mismatch in the real prose', () => {
    // A mensagem é construída antes da asserção para que uma falha diga QUAL
    // número divergiu, em que arquivo, e o que a rastreabilidade de fato traz.
    expect(
      findMismatches(anchors, root).map(
        (mismatch) =>
          `${mismatch.file} says ${mismatch.written} for hi:${mismatch.path}, ` +
          `traceability says ${mismatch.actual}`,
      ),
    ).toEqual([])
  })

  it('resolves every anchored path', () => {
    for (const anchor of anchors) {
      expect(() => findMismatches([anchor], root), anchor.path).not.toThrow()
    }
  })
})

describe('the guard goes red on the fixture that lies', () => {
  const fixture = readFileSync(
    join(REPOSITORY_ROOT, 'scripts', 'fixtures', 'prose', 'anchor-that-lies.md'),
    'utf8',
  )
  const extracted = extractAnchors('fixture.md', fixture)

  it('extracts both fixture anchors', () => {
    // Se o regex parasse de casar, os dois testes seguintes passariam verdes
    // sem ter conferido nada — o modo de falha que a fixture existe para
    // tornar visível.
    expect(extracted).toEqual([
      {
        file: 'fixture.md',
        written: '9999',
        path: 'decisions[transport.prescription.grpc].value',
      },
      {
        file: 'fixture.md',
        written: '3',
        path: 'decisions[transport.exam-composed-view.graphql].fieldThatNeverExisted',
      },
    ])
  })

  it('reports the wrong number as a mismatch, naming both values', () => {
    const lying = extracted.filter((anchor) => anchor.written === '9999')
    const mismatches = findMismatches(lying, root)
    expect(mismatches).toHaveLength(1)
    expect(mismatches[0]?.written).toBe('9999')
    expect(mismatches[0]?.actual).toBe('0.3892')
  })

  it('throws on the anchor whose path does not resolve', () => {
    const broken = extracted.filter((anchor) => anchor.path.includes('fieldThatNeverExisted'))
    expect(() => findMismatches(broken, root)).toThrow(/does not resolve/)
    expect(() => findMismatches(broken, root)).toThrow(/fieldThatNeverExisted/)
  })
})

describe('the anchor syntax itself', () => {
  it('reads a value, a path, and tolerates a line break between them', () => {
    expect(extractAnchors('x.md', 'A razão foi `0.3892`\n<!-- hi:decisions[a.b].value -->.')).toEqual(
      [{ file: 'x.md', written: '0.3892', path: 'decisions[a.b].value' }],
    )
  })

  it('ignores a comment that is not an anchor and a number that has none', () => {
    expect(extractAnchors('x.md', 'A razão foi `0.3892`.')).toEqual([])
    expect(extractAnchors('x.md', '`0.3892` <!-- not an anchor -->')).toEqual([])
    // ESTA é a limitação declarada do guarda, exercitada para que seja uma
    // decisão e não um descuido: um número SEM âncora passa intacto. A
    // mitigação é de redação, não de ferramenta.
  })

  it('renders a leaf as prose and refuses an object', () => {
    expect(asProse(0.3892)).toBe('0.3892')
    expect(asProse(5)).toBe('5')
    expect(asProse(['a', 'b'])).toBe('a, b')
    // Ancorar um objeto inteiro faria o guarda comparar formatação em vez de
    // número, e uma falha dele deixaria de significar "a prosa mentiu".
    expect(() => asProse({ value: 1 })).toThrow(/no prose form/)
  })
})
