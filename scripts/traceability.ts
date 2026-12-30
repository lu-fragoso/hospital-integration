// RASTREABILIDADE ENTRE REPOSITORIOS, mecanizada.
//
// O README do `api-styles-lab` diz, com todas as letras, que este repositório é
// onde as medições dele são aplicadas, e que "decisão rastreável entre
// repositórios é o objetivo". Prosa é exatamente onde o `git diff --exit-code`
// não alcança — foi assim que duas afirmações erradas sobreviveram no irmão. O
// que este módulo faz é tirar a citação da prosa e pô-la num arquivo que um
// script consegue conferir contra a FONTE.
//
// São quatro verificações independentes, e cada uma pega um defeito diferente:
//
//   1. ESTRUTURA — cada `status` exige campos diferentes. `measured` sem SHA do
//      irmão é uma citação que não pode ser conferida; `unmeasured` com valor é
//      uma contradição.
//   2. DERIVAÇÃO — todo número PUBLICADO que não está no artefato do irmão (o
//      "2,57x menor" é `1 / 0.3892`) é recalculado aqui a partir do valor que
//      está. Um campo derivado publicado sem ninguém recalcular é literalmente
//      "um campo que vem de lugar nenhum", e este projeto já publicou dois.
//   3. LINHA DO README — por status. `unmeasured` obriga as palavras "ainda não
//      medido" na linha daquela decisão; `convention` proíbe citar medição;
//      `pending-sibling` proíbe apontar o irmão como fonte e proíbe a palavra
//      "vencedora"; e uma decisão pode declarar palavras proibidas na sua
//      linha — é assim que "latência" sai da justificativa do gRPC e fica fora.
//   4. ONLINE — resolve o caminho citado dentro do `results.json` REAL do
//      irmão, no commit pinado, e compara. É a parte que impede o
//      apodrecimento: o número não é copiado e esquecido, é verificado.
//
// A verificação online precisa do repositório irmão em disco. Quando ele não
// está, as três primeiras continuam valendo e a quarta se declara NÃO
// EXECUTADA — e `REQUIRE_SIBLING_VERIFICATION=1` transforma isso em erro, que é
// como o CI a torna obrigatória. "Não rodou" e "rodou e passou" nunca são o
// mesmo verde.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const STATUSES = [
  'measured',
  // MEDIDO AQUI, não citado de fora. O status nasceu na Fase 2: a comparação
  // entre orquestração e coreografia é a única decisão deste repositório cujo
  // lastro é um artefato PRÓPRIO, e `measured` exige um irmão pinado. Forçá-la
  // a `measured` exigiria inventar um irmão; deixá-la em `unmeasured` depois de
  // medida seria a mentira simétrica da que este arquivo existe para impedir.
  'measured-locally',
  'unmeasured',
  'convention',
  'pending-sibling',
  'ported',
] as const
export type Status = (typeof STATUSES)[number]

export interface SiblingReference {
  readonly repo: string
  readonly artifact: string | null
  readonly path: string | null
}

export interface Derivation {
  readonly op: 'inverse'
  readonly round: number
  readonly value: number
}

export interface Caveat {
  readonly text: string
  readonly path: string | null
  readonly value: number | null
  readonly derived?: Readonly<Record<string, Derivation>>
}

export interface Companion {
  readonly path: string
  readonly value: number
}

export interface Decision {
  readonly decision: string
  readonly status: Status
  readonly readmeMarker: string
  readonly sibling?: SiblingReference
  readonly value?: number
  readonly derived?: Readonly<Record<string, Derivation>>
  readonly companions?: Readonly<Record<string, Companion>>
  readonly caveats?: Readonly<Record<string, Caveat>>
  readonly forbiddenInReadmeLine?: readonly string[]
  readonly plannedArtifact?: string
  /** O artefato DESTE repositório que sustenta a decisão. Só `measured-locally`. */
  readonly localArtifact?: string
  readonly portedTo?: string
}

/**
 * A chave sob a qual um artefato local resolve nas âncoras de prosa.
 *
 * `benchmark/saga-debuggability/results.json` resolve em
 * `results[saga-debuggability]`. A derivação é feita aqui, num lugar só, para
 * que a regra do README e a raiz do guarda de prosa não possam discordar.
 */
export function localResultKeyOf(artifact: string): string {
  const match = /^benchmark\/([^/]+)\/results\.json$/.exec(artifact)
  if (match === null || match[1] === undefined) {
    throw new Error(
      `"${artifact}" is not a local benchmark artifact. The shape is ` +
        'benchmark/<name>/results.json, and the name is the key its anchors resolve under.',
    )
  }
  return match[1]
}

export interface PinnedSibling {
  readonly repository: string
  readonly commit: string
}

export interface Traceability {
  readonly pinnedSiblings: Readonly<Record<string, PinnedSibling>>
  readonly decisions: Readonly<Record<string, Decision>>
}

export function loadTraceability(repositoryRoot: string): Traceability {
  return JSON.parse(
    readFileSync(join(repositoryRoot, 'docs', 'traceability.json'), 'utf8'),
  ) as Traceability
}

// ───────────────────────────────────────────────────────────────────────────
// Caminhos.
//
// `httpRoundtrips.rest` e `scenarios[1].ratio` são a sintaxe do artefato do
// irmão. `decisions[transport.prescription.grpc].value` é a sintaxe das
// âncoras de prosa — e é por causa dela que o colchete aceita uma chave COM
// PONTO dentro: os ids de decisão têm ponto, e dividir só por ponto os
// quebraria ao meio.

export function splitPath(path: string): readonly string[] {
  const segments: string[] = []
  let current = ''
  let inside = false
  for (const character of path) {
    if (character === '[') {
      if (current.length > 0) segments.push(current)
      current = ''
      inside = true
    } else if (character === ']') {
      segments.push(current)
      current = ''
      inside = false
    } else if (character === '.' && !inside) {
      if (current.length > 0) segments.push(current)
      current = ''
    } else {
      current += character
    }
  }
  if (current.length > 0) segments.push(current)
  return segments
}

export function resolvePath(root: unknown, path: string): unknown {
  let current: unknown = root
  for (const segment of splitPath(path)) {
    if (current === null || typeof current !== 'object') {
      throw new Error(`"${path}" does not resolve: "${segment}" was asked of something that is not an object`)
    }
    if (Array.isArray(current)) {
      const index = Number.parseInt(segment, 10)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw new Error(`"${path}" does not resolve: there is no index ${segment} in that array`)
      }
      current = current[index]
      continue
    }
    const record = current as Record<string, unknown>
    if (!Object.hasOwn(record, segment)) {
      throw new Error(
        `"${path}" does not resolve: there is no "${segment}" there. A renamed field with stale ` +
          'prose is exactly what this guard exists to catch.',
      )
    }
    current = record[segment]
  }
  return current
}

// ───────────────────────────────────────────────────────────────────────────
// 1. Estrutura.

export function checkStructure(document: Traceability): readonly string[] {
  const problems: string[] = []
  for (const [id, decision] of Object.entries(document.decisions)) {
    const where = `decision "${id}"`
    if (!(STATUSES as readonly string[]).includes(decision.status)) {
      problems.push(`${where}: unknown status "${decision.status}"`)
      continue
    }
    if (decision.readmeMarker !== `traceability:${id}`) {
      problems.push(`${where}: readmeMarker must be "traceability:${id}"`)
    }
    if (decision.status === 'measured' || decision.status === 'ported') {
      const sibling = decision.sibling
      if (sibling === undefined) {
        problems.push(`${where}: status "${decision.status}" requires a sibling reference`)
        continue
      }
      if (!Object.hasOwn(document.pinnedSiblings, sibling.repo)) {
        problems.push(`${where}: sibling "${sibling.repo}" is not pinned in pinnedSiblings`)
      }
    }
    if (decision.status === 'measured') {
      if (typeof decision.value !== 'number') {
        problems.push(`${where}: status "measured" requires a numeric value`)
      }
      if (decision.sibling?.artifact === null || decision.sibling?.path === null) {
        problems.push(`${where}: status "measured" requires sibling.artifact and sibling.path`)
      }
      const caveats = Object.keys(decision.caveats ?? {})
      if (caveats.length === 0) {
        // A medição irmã publicou ressalva em TODAS as suas medições. Uma
        // citação sem a ressalva colada mente por omissão, e a omissão é
        // justamente a falha de prosa que este projeto já cometeu duas vezes.
        problems.push(`${where}: status "measured" requires at least one caveat`)
      }
    }
    if (decision.status === 'measured-locally') {
      if (decision.localArtifact === undefined) {
        problems.push(
          `${where}: status "measured-locally" must name the artifact of THIS repository that ` +
            'backs it',
        )
      }
      if (decision.sibling !== undefined) {
        problems.push(`${where}: status "measured-locally" cites no sibling measurement`)
      }
      if (Object.keys(decision.caveats ?? {}).length === 0) {
        // A mesma regra de `measured`, pelo mesmo motivo: uma medição
        // publicada sem o que ela NÃO diz mente por omissão.
        problems.push(`${where}: status "measured-locally" requires at least one caveat`)
      }
    }
    if (decision.status === 'unmeasured') {
      if (decision.value !== undefined) {
        problems.push(`${where}: status "unmeasured" must carry no value`)
      }
      if (decision.plannedArtifact === undefined) {
        problems.push(`${where}: status "unmeasured" must name the artifact that would back it`)
      }
    }
    if (decision.status === 'convention' && decision.sibling !== undefined) {
      problems.push(`${where}: a convention cites no sibling measurement`)
    }
    if (decision.status === 'pending-sibling' && decision.sibling?.artifact !== null) {
      problems.push(`${where}: status "pending-sibling" means there is no artifact to cite yet`)
    }
    if (decision.status === 'ported' && decision.portedTo === undefined) {
      problems.push(`${where}: status "ported" must say where the code landed`)
    }
    for (const [name, caveat] of Object.entries(decision.caveats ?? {})) {
      if (caveat.text.trim().length === 0) {
        problems.push(`${where}: caveat "${name}" has no text`)
      }
      if ((caveat.path === null) !== (caveat.value === null)) {
        problems.push(`${where}: caveat "${name}" must have both a path and a value, or neither`)
      }
    }
  }
  return problems
}

// ───────────────────────────────────────────────────────────────────────────
// 2. Derivação.

export function applyDerivation(source: number, derivation: Derivation): number {
  if (derivation.op !== 'inverse') {
    throw new Error(`unknown derivation op "${derivation.op}"`)
  }
  if (source === 0) throw new Error('cannot invert zero')
  const factor = 10 ** derivation.round
  return Math.round((1 / source) * factor) / factor
}

interface DerivationSite {
  readonly where: string
  readonly source: number
  readonly derived: Readonly<Record<string, Derivation>>
}

function derivationSites(document: Traceability): readonly DerivationSite[] {
  const sites: DerivationSite[] = []
  for (const [id, decision] of Object.entries(document.decisions)) {
    if (decision.derived !== undefined && typeof decision.value === 'number') {
      sites.push({ where: `decision "${id}"`, source: decision.value, derived: decision.derived })
    }
    for (const [name, caveat] of Object.entries(decision.caveats ?? {})) {
      if (caveat.derived !== undefined && typeof caveat.value === 'number') {
        sites.push({
          where: `decision "${id}" caveat "${name}"`,
          source: caveat.value,
          derived: caveat.derived,
        })
      }
    }
  }
  return sites
}

export interface DerivationCheck {
  readonly problems: readonly string[]
  readonly verified: number
}

export function checkDerivations(document: Traceability): DerivationCheck {
  const problems: string[] = []
  let verified = 0
  for (const site of derivationSites(document)) {
    for (const [name, derivation] of Object.entries(site.derived)) {
      const recomputed = applyDerivation(site.source, derivation)
      verified += 1
      if (recomputed !== derivation.value) {
        problems.push(
          `${site.where}: derived "${name}" says ${derivation.value}, but ${derivation.op} of ` +
            `${site.source} rounded to ${derivation.round} is ${recomputed}`,
        )
      }
    }
  }
  return { problems, verified }
}

// ───────────────────────────────────────────────────────────────────────────
// 3. A linha do README.

/** O que a linha de cada status tem de conter, e o que ela não pode conter. */
export const README_RULES: Readonly<
  Record<Status, { readonly mustContain: readonly string[]; readonly mustNotContain: readonly string[] }>
> = {
  measured: { mustContain: [], mustNotContain: [] },
  // A linha precisa publicar número, e o número precisa resolver no artefato
  // local. A conferência do CAMINHO da âncora está em `checkReadme`.
  'measured-locally': { mustContain: [], mustNotContain: ['ainda não medido'] },
  // A regra que impede uma sessão futura de escrever "WebSocket, porque a
  // medição mostrou..." quando não mostrou.
  unmeasured: { mustContain: ['ainda não medido'], mustNotContain: [] },
  // Convenção é escolha por uniformidade. Se a linha citar medição, ou ela
  // está mentindo ou o status está errado.
  convention: { mustContain: ['convenção'], mustNotContain: ['medido', 'medição', 'medida'] },
  // A §7.6 manda citar "a forma vencedora do lab correspondente", e não vai
  // existir vencedor. A linha não pode fingir que existe.
  'pending-sibling': { mustContain: [], mustNotContain: ['vencedor', 'vencedora'] },
  ported: { mustContain: [], mustNotContain: [] },
}

export interface ReadmeLine {
  readonly id: string
  readonly line: string
}

/** Localiza a linha de cada decisão pelo marcador invisível que ela carrega. */
export function findMarkedLines(markdown: string): readonly ReadmeLine[] {
  const found: ReadmeLine[] = []
  for (const line of markdown.split(/\r?\n/)) {
    for (const match of line.matchAll(/<!--\s*traceability:([A-Za-z0-9_.-]+)\s*-->/g)) {
      const id = match[1]
      if (id !== undefined) found.push({ id, line })
    }
  }
  return found
}

export interface ReadmeCheck {
  readonly problems: readonly string[]
  readonly checkedIds: readonly string[]
}

export function checkReadme(document: Traceability, markdown: string): ReadmeCheck {
  const problems: string[] = []
  const marked = findMarkedLines(markdown)
  const byId = new Map<string, string[]>()
  for (const entry of marked) {
    byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry.line])
  }
  for (const id of byId.keys()) {
    if (!Object.hasOwn(document.decisions, id)) {
      problems.push(`the README marks "${id}", which is not a decision in traceability.json`)
    }
  }
  const checkedIds: string[] = []
  for (const [id, decision] of Object.entries(document.decisions)) {
    const lines = byId.get(id)
    if (lines === undefined) {
      problems.push(`decision "${id}" has no line in the README carrying its marker`)
      continue
    }
    if (lines.length > 1) {
      problems.push(`decision "${id}" is marked on ${lines.length} README lines; it must be one`)
      continue
    }
    const line = lines[0] as string
    const lowered = line.toLowerCase()
    const rules = README_RULES[decision.status]
    for (const required of rules.mustContain) {
      if (!lowered.includes(required.toLowerCase())) {
        problems.push(
          `decision "${id}" is "${decision.status}", so its README line must contain "${required}"`,
        )
      }
    }
    for (const forbidden of [...rules.mustNotContain, ...(decision.forbiddenInReadmeLine ?? [])]) {
      if (lowered.includes(forbidden.toLowerCase())) {
        problems.push(
          `decision "${id}" is "${decision.status}", so its README line must not contain ` +
            `"${forbidden}" — and it does`,
        )
      }
    }
    if (decision.status === 'pending-sibling' && decision.sibling !== undefined) {
      if (lowered.includes(decision.sibling.repo.toLowerCase())) {
        problems.push(
          `decision "${id}" is "pending-sibling", so its README line must not point at ` +
            `"${decision.sibling.repo}" as the source`,
        )
      }
    }
    if (decision.status === 'convention' && /<!--\s*hi:/.test(line)) {
      problems.push(`decision "${id}" is a convention and its README line anchors a number`)
    }
    if (decision.status === 'measured-locally' && decision.localArtifact !== undefined) {
      const anchor = `hi:results[${localResultKeyOf(decision.localArtifact)}]`
      if (!line.includes(anchor)) {
        problems.push(
          `decision "${id}" is "measured-locally" and its README line anchors no number from ` +
            `${decision.localArtifact}: it must carry <!-- ${anchor}... -->`,
        )
      }
    }
    if (decision.status === 'measured') {
      // A ressalva viaja colada: toda ressalva COM número precisa do seu
      // número ancorado na mesma linha. Sem isto, a citação publica a vantagem
      // e deixa o preço dela fora da vista.
      for (const [name, caveat] of Object.entries(decision.caveats ?? {})) {
        if (caveat.value === null) continue
        const anchor = `hi:decisions[${id}].caveats.${name}`
        if (!line.includes(anchor) && !line.includes(`${anchor}.`)) {
          problems.push(
            `decision "${id}" is measured and caveat "${name}" has a number: its README line must ` +
              `anchor it with <!-- ${anchor}.value --> (or a derived value under it)`,
          )
        }
      }
      if (!line.includes(`hi:decisions[${id}].`)) {
        problems.push(`decision "${id}" is measured and its README line anchors nothing`)
      }
    }
    checkedIds.push(id)
  }
  return { problems, checkedIds }
}

// ───────────────────────────────────────────────────────────────────────────
// 4. Online, contra o artefato real do irmão no commit pinado.

export function siblingPathFor(name: string, environment: NodeJS.ProcessEnv): string | undefined {
  const explicit = environment[`SIBLING_${name.toUpperCase().replace(/-/g, '_')}_PATH`]
  if (explicit !== undefined && explicit.length > 0) return explicit
  const neighbour = join(process.cwd(), '..', name)
  return existsSync(join(neighbour, '.git')) ? neighbour : undefined
}

export function readSiblingArtifact(
  siblingPath: string,
  commit: string,
  artifact: string,
): unknown {
  const raw = execFileSync('git', ['-C', siblingPath, 'show', `${commit}:${artifact}`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return JSON.parse(raw) as unknown
}

export interface SiblingCheck {
  readonly problems: readonly string[]
  /** Quantas comparações numéricas foram de fato feitas contra o artefato do irmão. */
  readonly verified: number
  readonly skippedSiblings: readonly string[]
}

export function verifyAgainstSiblings(
  document: Traceability,
  environment: NodeJS.ProcessEnv,
): SiblingCheck {
  const problems: string[] = []
  const skipped = new Set<string>()
  let verified = 0
  const artifacts = new Map<string, unknown>()

  for (const [id, decision] of Object.entries(document.decisions)) {
    const sibling = decision.sibling
    if (sibling === undefined || sibling.artifact === null) continue
    if (!sibling.artifact.endsWith('.json')) continue
    const pinned = document.pinnedSiblings[sibling.repo]
    if (pinned === undefined) continue
    const path = siblingPathFor(sibling.repo, environment)
    if (path === undefined) {
      skipped.add(sibling.repo)
      continue
    }
    const key = `${sibling.repo}@${pinned.commit}:${sibling.artifact}`
    let artifact = artifacts.get(key)
    if (artifact === undefined) {
      try {
        artifact = readSiblingArtifact(path, pinned.commit, sibling.artifact)
        artifacts.set(key, artifact)
      } catch (error) {
        problems.push(`decision "${id}": could not read ${key} — ${String(error)}`)
        continue
      }
    }

    const comparisons: { label: string; path: string | null; value: number | null }[] = [
      { label: 'value', path: sibling.path, value: decision.value ?? null },
      ...Object.entries(decision.companions ?? {}).map(([name, companion]) => ({
        label: `companion "${name}"`,
        path: companion.path,
        value: companion.value,
      })),
      ...Object.entries(decision.caveats ?? {}).map(([name, caveat]) => ({
        label: `caveat "${name}"`,
        path: caveat.path,
        value: caveat.value,
      })),
    ]

    for (const comparison of comparisons) {
      if (comparison.path === null || comparison.value === null) continue
      let actual: unknown
      try {
        actual = resolvePath(artifact, comparison.path)
      } catch (error) {
        problems.push(`decision "${id}" ${comparison.label}: ${String(error)}`)
        continue
      }
      verified += 1
      if (actual !== comparison.value) {
        problems.push(
          `decision "${id}" ${comparison.label}: traceability.json says ${comparison.value}, ` +
            `${key} path ${comparison.path} says ${JSON.stringify(actual)}`,
        )
      }
    }
  }
  return { problems, verified, skippedSiblings: [...skipped].sort() }
}
