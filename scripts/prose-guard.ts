// O GUARDA DE PROSA — a resposta direta a "prosa é onde o `git diff
// --exit-code` não alcança".
//
// Mesmo dispositivo do `clean-vs-ddd`, e a razão continua valendo: o
// `docs/traceability.json` é conferido contra a fonte, o README não é. Um
// número pode envelhecer no texto sem que nada fique vermelho. Isso já custou
// duas afirmações erradas publicadas no repositório irmão.
//
// A FORMA. Todo número citado na prosa vem com uma âncora HTML invisível na
// renderização:
//
//     O payload gRPC é `0.3892` <!-- hi:decisions[transport.prescription.grpc].value --> do REST.
//
// O guarda varre os arquivos de prosa, extrai os pares `(valor, caminho)`,
// resolve cada caminho dentro do `traceability.json` e falha se divergir.
//
// OS GUARDAS DO PRÓPRIO GUARDA, sem os quais ele é mais uma decoração verde:
//
//   1. falha se um caminho ancorado NÃO EXISTIR — campo renomeado sem
//      atualizar a prosa;
//   2. falha se a contagem total de âncoras ficar abaixo de um LITERAL PINADO.
//      Um regex que para de casar por mudança de formatação passaria verde com
//      zero âncoras, que é a pior forma de verde que existe;
//   3. fixture negativa: um markdown com âncora deliberadamente errada, sobre o
//      qual o guarda TEM que falhar.
//
// O QUE ELE NÃO PEGA, e vai dito no README com estas palavras: afirmação
// qualitativa sem número. "A orquestração é mais depurável" não tem âncora
// possível. A mitigação é de redação — o texto evita adjetivo de desempenho e,
// onde ele for inevitável, a frase seguinte traz o número ancorado.
//
// A RAIZ DE RESOLUÇÃO tem duas metades. `decisions[...]` resolve dentro do
// `docs/traceability.json` — as citações ao repositório irmão. `results[...]`
// resolve dentro dos `benchmark/*/results.json` DESTE repositório, que a Fase
// 1 trouxe. As duas na mesma raiz porque a prosa não distingue: um número é um
// número, e todo número publicado tem de resolver em algum lugar verificável.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePath, type Traceability } from './traceability.ts'

/**
 * `<valor>` seguido de `<!-- hi:caminho -->`.
 *
 * O valor vem em crase para se destacar na renderização, e o que entra na
 * comparação é o conteúdo dela. O espaço entre os dois é opcional e pode ser
 * quebra de linha, porque o editor quebra ali.
 */
const ANCHOR = /`([^`]+)`\s*<!--\s*hi:([A-Za-z0-9_.[\]-]+)\s*-->/g

export interface ProseAnchor {
  readonly file: string
  readonly written: string
  readonly path: string
}

export function extractAnchors(file: string, markdown: string): readonly ProseAnchor[] {
  const anchors: ProseAnchor[] = []
  for (const match of markdown.matchAll(ANCHOR)) {
    const written = match[1]
    const path = match[2]
    if (written === undefined || path === undefined) continue
    anchors.push({ file, written, path })
  }
  return anchors
}

/**
 * Como um valor do JSON vira texto comparável com o que está na prosa.
 *
 * Objeto NÃO tem forma de prosa: ancorar um objeto inteiro faria o guarda
 * comparar formatação em vez de número, e uma falha dele deixaria de
 * significar "a prosa mentiu".
 */
export function asProse(value: unknown): string {
  if (Array.isArray(value)) return value.map((item) => asProse(item)).join(', ')
  if (value === null) return 'null'
  if (typeof value === 'object') {
    throw new Error(
      'an object has no prose form. Anchor a leaf field, or a list of leaves — anchoring a whole ' +
        'object would make the guard compare formatting instead of a number.',
    )
  }
  return String(value)
}

export interface ProseMismatch {
  readonly file: string
  readonly path: string
  readonly written: string
  readonly actual: string
}

export function findMismatches(
  anchors: readonly ProseAnchor[],
  root: unknown,
): readonly ProseMismatch[] {
  const mismatches: ProseMismatch[] = []
  for (const anchor of anchors) {
    const actual = asProse(resolvePath(root, anchor.path))
    if (actual !== anchor.written) {
      mismatches.push({ file: anchor.file, path: anchor.path, written: anchor.written, actual })
    }
  }
  return mismatches
}

/**
 * Os arquivos varridos. Lista LITERAL e não uma glob: um arquivo de prosa novo
 * tem de entrar aqui de propósito, e uma glob que deixasse de casar por causa
 * de um rename passaria verde varrendo nada.
 */
export const PROSE_FILES = [
  'README.md',
  'benchmark/patient-history/README.md',
  'benchmark/saga-debuggability/README.md',
  'docs/adr-002-orquestracao-ou-coreografia.md',
  'docs/adr-003-persistencia-logica-vs-fisica.md',
  'docs/adr-004-yarn4-node-modules.md',
  'docs/adr-005-cqrs.md',
  'docs/arquitetura/index.md',
  'docs/arquitetura/01-visualizacao-de-negocio.md',
  'docs/arquitetura/02-condutores-arquiteturais.md',
  'docs/arquitetura/03-estilo-arquitetural.md',
  'docs/arquitetura/04-plataforma-tecnologica.md',
  'docs/arquitetura/05-visualizacao-logica.md',
  'docs/arquitetura/06-topologia-fisica.md',
  'docs/arquitetura/07-persistencia.md',
  'docs/arquitetura/09-seguranca.md',
  'docs/arquitetura/10-interoperabilidade.md',
] as const

export interface ProseFile {
  readonly file: string
  readonly markdown: string
}

export function readProseFiles(repositoryRoot: string): readonly ProseFile[] {
  return PROSE_FILES.map((file) => ({
    file,
    markdown: readFileSync(join(repositoryRoot, file), 'utf8'),
  }))
}

/**
 * Os artefatos locais, lidos do disco.
 *
 * Lista LITERAL, como `PROSE_FILES` e pelo mesmo motivo: um benchmark novo
 * entra aqui de propósito. Uma glob que deixasse de casar resolveria zero
 * âncoras e o guarda ficaria verde sem ter lido nada — e `prose-guard.spec.ts`
 * pina a contagem exata por arquivo justamente para que isso fique vermelho.
 */
export const LOCAL_RESULTS = ['patient-history', 'saga-debuggability'] as const

export function readLocalResults(repositoryRoot: string): Record<string, unknown> {
  const results: Record<string, unknown> = {}
  for (const name of LOCAL_RESULTS) {
    results[name] = JSON.parse(
      readFileSync(join(repositoryRoot, 'benchmark', name, 'results.json'), 'utf8'),
    ) as unknown
  }
  return results
}

/**
 * A raiz em que as âncoras resolvem: a rastreabilidade mais os artefatos
 * locais, sob a chave `results`.
 */
export function anchorRoot(
  traceability: Traceability,
  results: Record<string, unknown>,
): unknown {
  return { ...traceability, results }
}
