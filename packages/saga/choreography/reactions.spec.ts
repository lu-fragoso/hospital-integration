// NENHUM COMPONENTE CONHECE A SEQUÊNCIA — provado sobre o GRAFO DE IMPORTS de
// verdade, não por uma varredura de texto.
//
// A ARMADILHA ESPECÍFICA QUE ESTE ARQUIVO EVITA está escrita no plano: "um
// teste de 'nenhum componente conhece a sequência' que passa porque faz grep
// nos arquivos errados". Um `grep` por `FORWARD_STEPS` em `apps/` passaria
// verde para sempre se alguém renomeasse a constante, movesse o arquivo, ou
// alcançasse a sequência por um barril — e as três coisas acontecem.
//
// Então o que este arquivo assere é o resultado do `dependency-cruiser` sobre
// o repositório real, com `tsPreCompilationDeps` (import de tipo conta) e com
// a regra escrita por ALCANÇABILIDADE. A fixture negativa que derruba a regra
// está em `scripts/fixtures/depcruise/only-the-orchestrator-knows-the-sequence/`
// e é exercitada por `scripts/dependency-rules.spec.ts`; aqui o que se verifica
// é a outra metade: que o repositório real obedece, e que a verificação está
// olhando para um grafo que de fato contém os dois lados.
//
// A SEGUNDA METADE DO ARQUIVO é o teste de unidade de handler — o único uso
// autorizado do barramento em processo pela decisão D4 do plano. Ele entrega
// um envelope a uma tabela de reações e observa a decisão, sem broker, sem
// banco e sem processo. Um spec de COMPENSAÇÃO que fizesse isso seria
// vermelho: `.dependency-cruiser.js` proíbe `packages/saga/compensation/` de
// alcançar o adaptador.
import { describe, expect, it } from 'vitest'
import { EVENT_TYPES } from '@hospital/contracts'
import { CountingClock, CountingIdFactory } from '@hospital/messaging'
import { deliveryOf } from '@hospital/messaging/in-process'
import { cruiseDirectory, violatedRuleNames } from '../../../scripts/dependency-rules.ts'
import { EHR_REACTIONS } from './ehr-reactions.ts'
import { PHARMACY_REACTIONS } from './pharmacy-reactions.ts'
import { reactedEvents, sagaReactionHandler } from './saga-consumer.ts'

const REPOSITORY_ROOT = process.cwd()

describe('no service can reach the step sequence, and the check looks at a real graph', () => {
  const outcome = cruiseDirectory('.', REPOSITORY_ROOT)

  it('cruised a graph that contains both the services and the sequence module', () => {
    // SEM ESTA ASSERÇÃO o teste seguinte seria verde sobre zero módulos, que é
    // a pior forma de verde que existe. Os dois lados têm de estar no grafo
    // para que "um não alcança o outro" signifique alguma coisa.
    expect(outcome.modules).toContain('packages/saga/orchestration/sequence.ts')
    expect(outcome.modules).toContain('apps/ehr/src/service.ts')
    expect(outcome.modules).toContain('apps/pharmacy/src/service.ts')
    expect(outcome.modules).toContain('apps/orchestrator/src/service.ts')
  })

  it('finds no violation of the rule in the repository as it is', () => {
    expect(violatedRuleNames(outcome)).not.toContain('only-the-orchestrator-knows-the-sequence')
    expect(outcome.violations).toEqual([])
  })
})

describe('each reaction table is local knowledge, and nothing more', () => {
  it('answers events the two services actually publish, never an invented one', () => {
    for (const event of [...reactedEvents(EHR_REACTIONS), ...reactedEvents(PHARMACY_REACTIONS)]) {
      expect(EVENT_TYPES as readonly string[]).toContain(event)
    }
  })

  it('gives the EHR three reactions, none of which names the pharmacy', () => {
    expect(reactedEvents(EHR_REACTIONS)).toEqual([
      'dispensation.confirmed',
      'stock.reservation.failed',
      'reservation.released',
    ])
    // Os passos do Prontuário são DELE. Nenhuma reação dele executa passo da
    // Farmácia — e `ports.ts` recusaria se alguma tentasse.
    expect(EHR_REACTIONS.every((reaction) => reaction.step.service === 'ehr')).toBe(true)
  })

  it('gives the pharmacy five reactions, none of which names the EHR', () => {
    expect(reactedEvents(PHARMACY_REACTIONS)).toEqual([
      'prescription.created',
      'stock.reserved',
      'prescription.fulfilment.failed',
      'dispensation.cancelled',
      'dispensation.failed',
    ])
    expect(PHARMACY_REACTIONS.every((reaction) => reaction.step.service === 'pharmacy')).toBe(true)
  })

  it('sends every compensation reaction to the dead-letter exchange when it gives up', () => {
    // Uma compensação que esgota as tentativas não tem a quem contar: ela ERA
    // o plano de recuperação. O destino é a DLQ, e a partir dali a resolução é
    // intervenção humana.
    for (const reaction of [...EHR_REACTIONS, ...PHARMACY_REACTIONS]) {
      if (reaction.step.kind !== 'compensation') continue
      expect(reaction.onExhausted.kind).toBe('dead-letter')
    }
  })

  it('turns every forward refusal into a published fact, never into a dead letter', () => {
    for (const reaction of [...EHR_REACTIONS, ...PHARMACY_REACTIONS]) {
      if (reaction.step.kind !== 'forward') continue
      expect(reaction.onExhausted.kind).toBe('publish')
    }
  })
})

describe('a handler, in unit, over the in-process bus', () => {
  // O ÚNICO USO AUTORIZADO DO BARRAMENTO EM PROCESSO, pela decisão D4 do
  // plano: teste de unidade de handler. Nenhuma compensação é exercitada aqui,
  // e nenhuma conclusão sobre compensação sai daqui.
  function handler(reactions: typeof EHR_REACTIONS): ReturnType<typeof sagaReactionHandler> {
    return sagaReactionHandler({
      database: null as never,
      clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
      eventIds: new CountingIdFactory('EVT-TEST-'),
      invoke: async () => ({}),
      reactions,
    })
  }

  it('ignores a saga the mediator is conducting, without touching the database', async () => {
    // `database: null` é o ponto: se o handler tocasse o banco antes de
    // decidir, isto estouraria. Ele confirma a mensagem e não faz nada, porque
    // numa saga orquestrada quem conduz é o mediador.
    const decision = await handler(EHR_REACTIONS)(
      deliveryOf('dispensation.confirmed', 'SAGA-O-00001', {
        dispensationId: 'DSP-00001',
        reservationId: 'RSV-00001',
        prescriptionId: 'PRE-00003',
      }),
    )
    expect(decision).toBe('ack')
  })

  it('refuses a routing key no reaction of this service answers', async () => {
    await expect(
      handler(EHR_REACTIONS)(
        deliveryOf('stock.reserved', 'SAGA-00003', {
          reservationId: 'RSV-00001',
          prescriptionId: 'PRE-00003',
          lines: [{ medicationId: 'MED-00001', quantity: 2 }],
        }),
      ),
    ).rejects.toThrow(/binding and the reaction table disagree/)
  })

  it('refuses two reactions answering the same event in one service', () => {
    const duplicated = [...EHR_REACTIONS, EHR_REACTIONS[0] as (typeof EHR_REACTIONS)[number]]
    expect(() => handler(duplicated)).toThrow(/One event, one step/)
  })

  it('refuses a saga id that names no variant', async () => {
    await expect(
      handler(EHR_REACTIONS)(
        deliveryOf('dispensation.confirmed', 'CORRELATION-1', {
          dispensationId: 'DSP-00001',
          reservationId: 'RSV-00001',
          prescriptionId: 'PRE-00003',
        }),
      ),
    ).rejects.toThrow(/does not name a saga of this platform/)
  })
})
