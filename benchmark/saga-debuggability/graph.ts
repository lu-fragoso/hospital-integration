// QUEM PRECISA CONHECER QUEM — extraído do código, nunca escrito à mão.
//
// É a terceira linha da tabela da §7.2, e o plano é explícito sobre a forma:
// "Triplas `(publicador, tipo de evento, assinante)` na coreografia; arestas
// `(orquestrador → serviço)` mais arestas serviço→serviço na orquestração.
// EXTRAÍDO DO REGISTRO DE HANDLERS POR SCRIPT, NUNCA ESCRITO À MÃO."
//
// A razão de ser por script é a mesma de sempre neste repositório: uma lista
// escrita à mão é um campo publicado que vem de lugar nenhum. Ela fica certa
// no dia em que é escrita e passa a mentir na primeira reação acrescentada.
//
// ───────────────────────────────────────────────────────────────────────────
// AS DUAS METADES DA EXTRAÇÃO, e por que a segunda precisa ler o fonte.
//
// **Quem ASSINA** sai de dentro do processo: `EHR_REACTIONS` e
// `PHARMACY_REACTIONS` são objetos, e cada reação diz a qual evento responde.
// O DONO de cada tabela não é lido do nome do arquivo — ele é derivado do
// `service` declarado pelos passos que a tabela executa, e a extração falha se
// uma tabela misturar donos. Um serviço que executasse passo de outro não é um
// detalhe de medição: é a quinta armadilha do plano.
//
// **Quem PUBLICA** não tem objeto equivalente. Um evento é publicado por uma
// chamada a `appendToOutbox` no meio de um comando, e a única forma de saber
// quem a faz sem escrever uma segunda tabela à mão é LER O FONTE. A varredura
// procura `eventType: '<tipo>'` nos diretórios dos três processos, com os
// comentários removidos — `stripComments` existe por isso: os arquivos que
// explicam um evento citam o nome dele na prosa.
//
// O GUARDA DA EXTRAÇÃO: os ONZE tipos declarados em `packages/contracts` têm
// de ter publicador, e cada um exatamente um. Se a varredura parar de casar —
// uma formatação diferente, um `as const` a mais — o número cai e a extração
// FALHA em vez de publicar um grafo menor. Uma medição que encolhe em silêncio
// é pior que nenhuma.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { EVENT_TYPES, type EventType } from '@hospital/contracts'
import {
  reactedEvents,
  EHR_REACTIONS,
  PHARMACY_REACTIONS,
  type Reaction,
} from '@hospital/saga'
import { compensationFor, FORWARD_STEPS } from '@hospital/saga/orchestration'
import { stripComments } from '../../scripts/source-scan.ts'

/** Os três processos do compose. O mediador é um deles desde a Fase 2. */
export type Participant = 'ehr' | 'pharmacy' | 'orchestrator'

/**
 * ONDE CADA PROCESSO PUBLICA, por diretório.
 *
 * As tabelas de reação entram aqui porque o código que publica a recusa de um
 * passo esgotado mora nelas — e cada tabela é carregada por UM processo. A
 * conferência de que o arquivo e o dono concordam é feita abaixo, contra o
 * `service` dos passos, que é a fonte independente.
 */
export interface PublishingSource {
  readonly path: string
  readonly publisher: Participant
}

export const PUBLISHING_SOURCES: readonly PublishingSource[] = [
  { path: join('apps', 'ehr', 'src'), publisher: 'ehr' },
  { path: join('apps', 'pharmacy', 'src'), publisher: 'pharmacy' },
  { path: join('packages', 'saga', 'choreography', 'ehr-reactions.ts'), publisher: 'ehr' },
  { path: join('packages', 'saga', 'choreography', 'pharmacy-reactions.ts'), publisher: 'pharmacy' },
  { path: join('packages', 'saga', 'orchestration'), publisher: 'orchestrator' },
]

const PUBLICATION = /eventType:\s*'([a-z.]+)'/g

function sourceFilesUnder(root: string): readonly string[] {
  if (statSync(root).isFile()) return [root]
  const found: string[] = []
  for (const entry of readdirSync(root).sort()) {
    const full = join(root, entry)
    if (statSync(full).isDirectory()) {
      found.push(...sourceFilesUnder(full))
      continue
    }
    if (entry.endsWith('.ts') && !entry.endsWith('.spec.ts')) found.push(full)
  }
  return found
}

export class AmbiguousPublisher extends Error {
  constructor(eventType: string, publishers: readonly string[]) {
    super(
      `${eventType} is published from ${publishers.join(' and ')}. An event with two publishers ` +
        'makes "who knows whom" a number that depends on which one you looked at.',
    )
    this.name = 'AmbiguousPublisher'
  }
}

export class UnpublishedEvent extends Error {
  constructor(missing: readonly string[]) {
    super(
      `the scan found no publisher for ${missing.join(', ')}. Either the contract declares an ` +
        'event nobody publishes, or the scan stopped matching — and a graph that shrinks in ' +
        'silence is worse than no graph.',
    )
    this.name = 'UnpublishedEvent'
  }
}

/** Qual processo publica cada tipo de evento, por varredura do fonte. */
export function publishersOfEvents(
  repositoryRoot: string,
  sources: readonly PublishingSource[] = PUBLISHING_SOURCES,
): ReadonlyMap<EventType, Participant> {
  const found = new Map<EventType, Participant>()
  const where = new Map<EventType, string[]>()
  for (const source of sources) {
    for (const file of sourceFilesUnder(join(repositoryRoot, source.path))) {
      const code = stripComments(readFileSync(file, 'utf8'))
      for (const match of code.matchAll(PUBLICATION)) {
        const eventType = match[1] as EventType
        if (!(EVENT_TYPES as readonly string[]).includes(eventType)) continue
        const seen = where.get(eventType) ?? []
        if (!seen.includes(source.publisher)) seen.push(source.publisher)
        where.set(eventType, seen)
        found.set(eventType, source.publisher)
      }
    }
  }
  for (const [eventType, publishers] of where) {
    if (publishers.length > 1) throw new AmbiguousPublisher(eventType, publishers)
  }
  const missing = EVENT_TYPES.filter((eventType) => !found.has(eventType))
  if (missing.length > 0) throw new UnpublishedEvent(missing)
  return found
}

export class MixedReactionTable extends Error {
  constructor(services: readonly string[]) {
    super(
      `a reaction table runs steps owned by ${services.join(' and ')}. In the choreography each ` +
        'service runs ONLY its own steps; a table that mixes them means one service is ' +
        'orchestrating another from the inside.',
    )
    this.name = 'MixedReactionTable'
  }
}

/**
 * O dono de uma tabela de reações, DERIVADO dos passos que ela executa.
 *
 * Não do nome do arquivo: o nome é texto, e o `service` do passo é declaração.
 * Se os dois discordarem, é a declaração que vale e a extração para.
 */
export function ownerOfReactions(reactions: readonly Reaction[]): Participant {
  const services = [...new Set(reactions.map((reaction) => reaction.step.service))]
  if (services.length !== 1) throw new MixedReactionTable(services)
  return services[0] as Participant
}

export interface Triple {
  readonly publisher: Participant
  readonly eventType: EventType
  readonly subscriber: Participant
}

export interface ChoreographyGraph {
  /** `(publicador, evento, assinante)`. É este o número que a §7.2 chama de arestas. */
  readonly whoKnowsWhom: number
  readonly triples: readonly Triple[]
  /** Pares de serviços distintos ligados por alguma aresta, laço incluído. */
  readonly directedServicePairs: readonly string[]
  /** Quantos componentes carregam a fiação. Duas tabelas, dois serviços. */
  readonly componentsHoldingTheWiring: number
  /** Eventos publicados a que NINGUÉM reage. Fatos terminais, e são achado. */
  readonly eventsWithNoSubscriber: readonly EventType[]
}

/**
 * A `saga.compensation.failed` NÃO É ARESTA DE COREOGRAFIA NEM DE ORQUESTRAÇÃO.
 *
 * Ela não vai para o exchange de eventos: vai para a DEAD-LETTER EXCHANGE, e a
 * fila que a escuta não tem consumidor — tirar mensagem de lá é trabalho
 * humano, e isso está no README. Contá-la como aresta diria que alguém reage a
 * ela, e ninguém reage.
 */
export const DEAD_LETTER_ONLY: EventType = 'saga.compensation.failed'

export function choreographyGraph(repositoryRoot: string): ChoreographyGraph {
  const publishers = publishersOfEvents(repositoryRoot)
  const tables = [EHR_REACTIONS, PHARMACY_REACTIONS]
  const subscribers = new Map<EventType, Participant[]>()
  for (const table of tables) {
    const owner = ownerOfReactions(table)
    for (const eventType of reactedEvents(table)) {
      subscribers.set(eventType, [...(subscribers.get(eventType) ?? []), owner])
    }
  }

  const triples: Triple[] = []
  const eventsWithNoSubscriber: EventType[] = []
  for (const eventType of EVENT_TYPES) {
    if (eventType === DEAD_LETTER_ONLY) continue
    const publisher = publishers.get(eventType) as Participant
    const listening = subscribers.get(eventType) ?? []
    if (listening.length === 0) {
      eventsWithNoSubscriber.push(eventType)
      continue
    }
    for (const subscriber of listening) triples.push({ publisher, eventType, subscriber })
  }

  const pairs = [...new Set(triples.map((triple) => `${triple.publisher} -> ${triple.subscriber}`))]
  return {
    whoKnowsWhom: triples.length,
    triples,
    directedServicePairs: pairs.sort(),
    componentsHoldingTheWiring: tables.length,
    eventsWithNoSubscriber,
  }
}

export interface OrchestrationEdge {
  readonly from: 'orchestrator'
  readonly to: Participant
  readonly step: string
}

export interface OrchestrationGraph {
  readonly whoKnowsWhom: number
  readonly edges: readonly OrchestrationEdge[]
  readonly directedServicePairs: readonly string[]
  /** UM: a sequência inteira mora num arquivo, dentro de um processo. */
  readonly componentsHoldingTheWiring: number
  /** Arestas serviço → serviço. Zero, e é isso que a orquestração compra. */
  readonly serviceToServiceEdges: number
}

/**
 * As arestas da orquestração: o mediador chamando cada passo, pelo dono dele.
 *
 * `FORWARD_STEPS` mais `compensationFor` de cada um: são os SETE passos, e
 * cada um é uma chamada que o mediador faz. Nenhum serviço chama outro — e o
 * zero disso é um número publicado, não uma afirmação.
 */
export function orchestrationGraph(): OrchestrationGraph {
  const steps = [
    ...FORWARD_STEPS,
    ...FORWARD_STEPS.map((step) => compensationFor(step.name)).filter(
      (step): step is NonNullable<typeof step> => step !== null,
    ),
  ]
  const edges: OrchestrationEdge[] = steps.map((step) => ({
    from: 'orchestrator' as const,
    to: step.service as Participant,
    step: step.name,
  }))
  return {
    whoKnowsWhom: edges.length,
    edges,
    directedServicePairs: [...new Set(edges.map((edge) => `${edge.from} -> ${edge.to}`))].sort(),
    componentsHoldingTheWiring: 1,
    serviceToServiceEdges: 0,
  }
}
