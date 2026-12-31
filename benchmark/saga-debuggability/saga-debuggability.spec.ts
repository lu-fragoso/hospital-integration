// O ARTEFATO DA §7.2, conferido contra o que o código produz AGORA.
//
// Este arquivo MEDE DE NOVO — sobe os três processos, reinicia o banco, roda a
// saga que falha em S4 nas duas variantes, derruba a Farmácia — e compara o
// resultado com o `results.json` versionado. É a diferença entre "o arquivo
// existe" e "o arquivo é o que o repositório produz hoje".
//
// O CI faz a mesma coisa por outro caminho (`yarn benchmark:saga-debuggability`
// seguido de `git diff --exit-code`). Os dois existem de propósito: o do CI
// pega a regeneração byte a byte, inclusive formatação; este pega a mesma
// coisa dentro da suíte, onde a falha aparece com o campo que divergiu.
//
// E HÁ UM TERCEIRO GRUPO DE ASSERÇÕES AQUI, que o `git diff` não cobre: as
// FALHAS CONSTRUÍDAS dos extratores. Um extrator que não pode falhar publica
// um número que ninguém sabe se é verdade.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { EVENT_TYPES } from '@hospital/contracts'
import { localEnvironment, REPOSITORY_ROOT } from '@hospital/persistence'
import { EHR_REACTIONS, MAXIMUM_ATTEMPTS, PHARMACY_REACTIONS } from '@hospital/saga'
// `run.ts` NÃO é importado: ele é um script com efeito, e importá-lo rodaria a
// medição uma segunda vez, em paralelo com a deste arquivo, disputando as
// portas dos processos filhos.
import {
  measureSagaDebuggability,
  RESULTS_PATH,
  type SagaDebuggabilityResults,
} from './measure.ts'
import {
  choreographyGraph,
  orchestrationGraph,
  ownerOfReactions,
  publishersOfEvents,
  AmbiguousPublisher,
  DEAD_LETTER_ONLY,
  MixedReactionTable,
  PUBLISHING_SOURCES,
  UnpublishedEvent,
} from './graph.ts'
import { costOf, numstatOf, PatchNoLongerApplies, PATCHES, verifyApplies } from './fifth-step.ts'

const committed = JSON.parse(readFileSync(RESULTS_PATH, 'utf8')) as SagaDebuggabilityResults

let measured: SagaDebuggabilityResults

beforeAll(async () => {
  measured = await measureSagaDebuggability(localEnvironment())
}, 180_000)

describe('the committed artefact is what the code produces', () => {
  it('matches field for field', () => {
    expect(measured).toEqual(committed)
  })

  it('serialises to the same bytes, which is what the CI guard compares', () => {
    expect(`${JSON.stringify(measured, null, 2)}\n`).toBe(readFileSync(RESULTS_PATH, 'utf8'))
  })

  it('carries no clock, which is what makes two runs identical', () => {
    // A restrição global, conferida sobre o artefato e não sobre a intenção:
    // nenhum instante entra aqui. Um `recordedAt` que vazasse para o trace
    // quebraria o `git diff --exit-code` do CI sem ninguém ter mudado nada.
    const serialised = JSON.stringify(committed)
    expect(serialised).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
    expect(serialised).not.toMatch(/recordedAt/)
  })
})

describe('the five fields of the §7.2 table, counted over a real failed execution', () => {
  it('reads one artefact in the orchestration and two in the choreography', () => {
    expect(committed.variants.orchestration.stepsToTrace).toBe(1)
    expect(committed.variants.choreography.stepsToTrace).toBe(2)
    expect(committed.variants.orchestration.artefactsRead).toEqual(['saga.saga_log'])
    expect(committed.variants.choreography.artefactsRead).toEqual([
      'ehr.saga_log',
      'pharmacy.saga_log',
    ])
  })

  it('needs one connection in the orchestration and one per schema in the choreography', () => {
    expect(committed.variants.orchestration.servicesToInspect).toBe(1)
    expect(committed.variants.choreography.servicesToInspect).toBe(2)
    expect(committed.variants.orchestration.correlationLookups).toBe(1)
    expect(committed.variants.choreography.correlationLookups).toBe(2)
  })

  it('counts the edges, and they come from the handler registry, not from prose', () => {
    expect(committed.variants.orchestration.edges.whoKnowsWhom).toBe(orchestrationGraph().whoKnowsWhom)
    expect(committed.variants.choreography.edges.whoKnowsWhom).toBe(
      choreographyGraph(REPOSITORY_ROOT).whoKnowsWhom,
    )
    expect(committed.variants.orchestration.edges.componentsHoldingTheWiring).toBe(1)
    expect(committed.variants.choreography.edges.componentsHoldingTheWiring).toBe(2)
  })

  it('counts the fifth step from a patch that still applies to this commit', () => {
    expect(committed.variants.orchestration.servicesChangedToAddStep).toBe(2)
    expect(committed.variants.choreography.servicesChangedToAddStep).toBe(3)
    expect(committed.variants.orchestration.fifthStep.servicesChanged).toEqual([
      'ehr',
      'orchestrator',
    ])
    // A FARMÁCIA É A TERCEIRA, e ela não tem nada a ver com o passo novo: o
    // gatilho DELA mudou porque um passo entrou antes do que ela executa.
    expect(committed.variants.choreography.fifthStep.servicesChanged).toEqual([
      'ehr',
      'orchestrator',
      'pharmacy',
    ])
    expect(committed.variants.choreography.fifthStep.existingWiringRewired).toContain(
      'packages/saga/choreography/pharmacy-reactions.ts',
    )
    expect(committed.variants.orchestration.fifthStep.existingWiringRewired).toContain(
      'packages/saga/orchestration/sequence.ts',
    )
  })

  it('shows the whole saga from one place only in the orchestration', () => {
    const orchestration = committed.variants.orchestration
    const choreography = committed.variants.choreography
    expect(orchestration.entriesInLargestArtefact).toBe(orchestration.entriesTotal)
    // Na coreografia o maior fragmento é MENOR que o total: nenhum lugar tem
    // a saga inteira, e a união é montada por quem está depurando.
    expect(choreography.entriesInLargestArtefact).toBeLessThan(choreography.entriesTotal)
    expect(choreography.entriesInLargestArtefact).toBe(9)
    expect(choreography.entriesTotal).toBe(17)
  })

  it('records who writes `concluded`, and that in the choreography nobody does', () => {
    expect(committed.variants.orchestration.concludedWrittenBy).toBe('orchestrator')
    expect(committed.variants.choreography.concludedWrittenBy).toBeNull()
  })
})

describe('the measured execution is a failure, and the log says which kind', () => {
  it('has the injected step failing exactly MAXIMUM_ATTEMPTS times in both variants', () => {
    for (const variant of [committed.variants.orchestration, committed.variants.choreography]) {
      const failures = variant.trace.filter(
        (line) => line.step === 'MarkPrescriptionFulfilled' && line.outcome === 'failed',
      )
      expect(failures, variant.sagaId).toHaveLength(MAXIMUM_ATTEMPTS)
      expect(failures.map((line) => line.attempt)).toEqual([1, 2, 3])
    }
  })

  it('has the three compensations completed, which is what makes the shelf come back', () => {
    for (const variant of [committed.variants.orchestration, committed.variants.choreography]) {
      const compensations = variant.trace
        .filter((line) => line.kind === 'compensation' && line.outcome === 'completed')
        .map((line) => line.step)
      expect(compensations.sort(), variant.sagaId).toEqual([
        'CancelDispensation',
        'MarkPrescriptionUnfulfilled',
        'ReleaseReservation',
      ])
    }
    expect(committed.failedSaga.shelfAfter).toEqual(committed.failedSaga.shelfBefore)
  })

  it('publishes the one number that separates a refusal from a transport fault', () => {
    expect(committed.readingTheLog.domainRefusalLeaves).toBe(1)
    expect(committed.readingTheLog.injectedFaultLeaves).toBe(MAXIMUM_ATTEMPTS)
  })

  it('names the artefact the root cause is written in', () => {
    expect(committed.variants.orchestration.artefactHoldingTheRootCause).toBe('saga.saga_log')
    expect(committed.variants.choreography.artefactHoldingTheRootCause).toBe('ehr.saga_log')
    expect(committed.variants.orchestration.rootCause).toContain('UNAVAILABLE')
    expect(committed.variants.choreography.rootCause).toContain('UNAVAILABLE')
  })
})

describe('the comparison is not one-sided by construction', () => {
  it('puts every compared field on exactly one side', () => {
    const all = [
      ...committed.comparison.orchestrationCostsLess,
      ...committed.comparison.choreographyCostsLess,
      ...committed.comparison.indistinguishable,
    ]
    expect([...all].sort()).toEqual([
      'correlationLookups',
      'edges.componentsHoldingTheWiring',
      'edges.whoKnowsWhom',
      'fifthStep.existingWiringRewired',
      'fifthStep.filesChanged',
      'servicesChangedToAddStep',
      'servicesThatMustBeUpToStart',
      'servicesToInspect',
      'stepsToTrace',
    ])
    expect(new Set(all).size).toBe(all.length)
  })

  it('has the field the choreography wins, measured by killing a process', () => {
    // SEM ESTA LINHA A COMPARAÇÃO SERIA SUSPEITA. Um conjunto de campos em que
    // um dos lados vence tudo é um conjunto de campos escolhido. O acoplamento
    // de EXECUÇÃO é a vantagem que o plano atribui à coreografia, e aqui ela é
    // um número obtido DERRUBANDO a Farmácia.
    expect(committed.comparison.choreographyCostsLess).toEqual(['servicesThatMustBeUpToStart'])
    expect(committed.variants.orchestration.servicesThatMustBeUpToStart).toBe(3)
    expect(committed.variants.choreography.servicesThatMustBeUpToStart).toBe(1)
    expect(committed.executionCoupling.choreography).toEqual({
      accepted: true,
      status: 'pending',
    })
    expect(committed.executionCoupling.orchestration).toEqual({
      accepted: true,
      conclusion: 'compensated',
      failedStep: 'ReserveStock',
    })
  })

  it('pins what the orchestration wins, so a change is a deliberate diff', () => {
    expect(committed.comparison.orchestrationCostsLess).toEqual([
      'stepsToTrace',
      'servicesToInspect',
      'correlationLookups',
      'edges.whoKnowsWhom',
      'edges.componentsHoldingTheWiring',
      'servicesChangedToAddStep',
      'fifthStep.filesChanged',
      'fifthStep.existingWiringRewired',
    ])
    expect(committed.comparison.indistinguishable).toEqual([])
  })
})

describe('the graph extractor can fail, which is what makes it worth reading', () => {
  it('finds a publisher for every declared event type, and exactly one', () => {
    const publishers = publishersOfEvents(REPOSITORY_ROOT)
    expect([...publishers.keys()].sort()).toEqual([...EVENT_TYPES].sort())
    expect(publishers.get('prescription.created')).toBe('ehr')
    expect(publishers.get('stock.reserved')).toBe('pharmacy')
    expect(publishers.get('saga.compensation.failed')).toBe('orchestrator')
    // O QUARTO PUBLICADOR, da Fase 4. Ele publica e não assina nada.
    expect(publishers.get('exam.requested')).toBe('laboratory')
    expect(publishers.get('exam.reported')).toBe('laboratory')
  })

  it('CONSTRUCTED FAILURE: a scan that misses a publisher refuses to publish a smaller graph', () => {
    // O modo de falha real: a varredura para de casar — outra formatação, um
    // `as const` a mais — e o grafo encolhe em silêncio. Aqui ela é reduzida
    // de propósito, e o extrator PARA nomeando o que faltou.
    const reduced = PUBLISHING_SOURCES.filter((source) => !source.path.includes('pharmacy'))
    expect(() => publishersOfEvents(REPOSITORY_ROOT, reduced)).toThrow(UnpublishedEvent)
    expect(() => publishersOfEvents(REPOSITORY_ROOT, reduced)).toThrow(/stock\.reserved/)
  })

  it('CONSTRUCTED FAILURE: an event published from two places', () => {
    const doubled = [
      ...PUBLISHING_SOURCES,
      { path: join('apps', 'ehr', 'src'), publisher: 'pharmacy' as const },
    ]
    expect(() => publishersOfEvents(REPOSITORY_ROOT, doubled)).toThrow(AmbiguousPublisher)
  })

  it('derives the owner of a reaction table from the steps, not from the file name', () => {
    expect(ownerOfReactions(EHR_REACTIONS)).toBe('ehr')
    expect(ownerOfReactions(PHARMACY_REACTIONS)).toBe('pharmacy')
  })

  it('CONSTRUCTED FAILURE: a reaction table that runs steps of two services', () => {
    expect(() => ownerOfReactions([...EHR_REACTIONS, ...PHARMACY_REACTIONS])).toThrow(
      MixedReactionTable,
    )
  })

  it('leaves the dead-letter-only event out of both graphs, because nobody reacts to it', () => {
    const graph = choreographyGraph(REPOSITORY_ROOT)
    expect(graph.triples.map((triple) => triple.eventType)).not.toContain(DEAD_LETTER_ONLY)
    // E OS FATOS QUE NENHUM PARTICIPANTE DA SAGA CONSOME continuam declarados
    // em vez de desaparecidos. Eram dois até a Fase 3; são quatro agora,
    // porque os dois fatos do Laboratório atravessam o exchange e nenhuma
    // tabela de reação responde a eles.
    expect([...graph.eventsNoSagaParticipantReactsTo].sort()).toEqual([
      'exam.reported',
      'exam.requested',
      'prescription.fulfilled',
      'prescription.unfulfilled',
    ])
  })

  it('A FIELD THAT WAS RENAMED: "nobody subscribes" stopped being true in phase 4', () => {
    // `eventsWithNoSubscriber` dizia a verdade enquanto as tabelas de reação
    // eram os únicos assinantes do exchange. O modelo de leitura assina SETE
    // tipos, e quatro deles estão na lista acima — "ninguém assina" virou
    // falso para todos eles.
    //
    // A saída fácil seria pôr o modelo de leitura no grafo; ela foi recusada,
    // porque o grafo responde "quem precisa conhecer quem PARA A SAGA
    // FUNCIONAR" e o modelo de leitura não executa passo nenhum. Incluí-lo
    // mudaria `whoKnowsWhom` e a comparação que o ADR-002 publica.
    //
    // O campo mudou de NOME. Esta asserção existe para que a troca apareça no
    // diff como o que ela é.
    const graph = choreographyGraph(REPOSITORY_ROOT)
    expect(graph).not.toHaveProperty('eventsWithNoSubscriber')
    expect(graph).toHaveProperty('eventsNoSagaParticipantReactsTo')
    // E o grafo da saga NÃO se moveu por causa disso: o Laboratório publica e
    // não é assinado por participante nenhum.
    expect(graph.whoKnowsWhom).toBe(8)
    expect(graph.triples.every((triple) => triple.publisher !== 'laboratory')).toBe(true)
  })

  it('has no service-to-service edge in the orchestration, and says so with a zero', () => {
    expect(orchestrationGraph().serviceToServiceEdges).toBe(0)
    expect(orchestrationGraph().directedServicePairs).toEqual([
      'orchestrator -> ehr',
      'orchestrator -> pharmacy',
    ])
  })
})

describe('the fifth-step patches are evidence, not an anecdote', () => {
  it('still applies to this commit, both of them', () => {
    expect(() => verifyApplies(PATCHES.orchestration)).not.toThrow()
    expect(() => verifyApplies(PATCHES.choreography)).not.toThrow()
  })

  it('CONSTRUCTED FAILURE: a patch that no longer applies stops the measurement', () => {
    // Uma medição feita sobre um código que já não existe é exatamente a
    // afirmação que sobrevive na prosa depois de deixar de ser verdade.
    expect(() =>
      verifyApplies('stale.patch', join('scripts', 'fixtures', 'saga-debuggability')),
    ).toThrow(PatchNoLongerApplies)
  })

  it('derives every number from the patch, never from an annotation', () => {
    const orchestration = costOf(PATCHES.orchestration)
    const files = numstatOf(PATCHES.orchestration)
    expect(orchestration.filesChanged).toBe(files.length)
    expect(orchestration.linesAdded).toBe(
      files.reduce((total, file) => total + file.added, 0),
    )
    expect(orchestration.filesChanged).toBe(15)
    expect(costOf(PATCHES.choreography).filesChanged).toBe(17)
  })

  it('touches the same new step in both variants, which is what makes them comparable', () => {
    const inBoth = (patch: string): readonly string[] =>
      costOf(patch)
        .files.map((file) => file.path)
        .filter((path) => path.includes('authorise-coverage') || path.includes('coverage-authorisation'))
    expect(inBoth(PATCHES.orchestration)).toEqual(inBoth(PATCHES.choreography))
    expect(inBoth(PATCHES.orchestration)).toEqual([
      'apps/ehr/src/coverage-authorisation.ts',
      'packages/persistence/migrations/013-ehr-coverage-authorisation.sql',
      'packages/saga/steps/authorise-coverage.ts',
      'packages/saga/steps/revoke-coverage-authorisation.ts',
    ])
  })
})
