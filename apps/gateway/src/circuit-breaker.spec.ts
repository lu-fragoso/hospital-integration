// O CIRCUIT BREAKER, FORÇADO A MUDAR DE ESTADO.
//
// A sétima armadilha do plano é "circuit breaker que nunca abre: fica no
// código, aparece no diagrama, nunca muda de estado". A defesa que o plano
// exige, por extenso: "teste que o força a abrir POR CONTAGEM de falhas,
// assere que o estado aberto CURTO-CIRCUITA SEM CHAMAR o serviço de baixo, e
// exercita o MEIO-ABERTO — tudo com relógio injetado, nenhum `sleep`".
//
// As três coisas estão aqui, e a do meio é a que quase nunca se escreve: não
// basta asserir que a chamada falhou com o circuito aberto. É preciso asserir
// que o serviço de baixo **não foi chamado** — e para isso a chamada é um
// contador, não um servidor. Um teste que só olhasse o erro passaria
// igualmente contra um breaker que chama e depois descarta a resposta.
import { describe, expect, it } from 'vitest'
import { CountingClock } from '@hospital/messaging'
import { BreakerRegistry, CircuitBreaker, CircuitOpen } from './circuit-breaker.ts'

/** Um "serviço de baixo" que conta as chamadas e responde o que lhe mandarem. */
function downstream(outcomes: readonly ('ok' | 'fail')[]): {
  readonly call: () => Promise<string>
  readonly calls: () => number
} {
  let index = 0
  return {
    calls: () => index,
    call: async () => {
      const outcome = outcomes[Math.min(index, outcomes.length - 1)]
      index += 1
      if (outcome === 'fail') throw new Error('the service is down')
      return 'answered'
    },
  }
}

const NEVER_A_FAILURE = (): boolean => false

function breaker(clock: CountingClock, openForMilliseconds = 5_000): CircuitBreaker {
  return new CircuitBreaker({
    name: 'laboratory',
    clock,
    failureThreshold: 3,
    openForMilliseconds,
  })
}

describe('it opens by COUNT, not by rate and not by time', () => {
  it('stays closed while the failures are below the threshold', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const subject = breaker(clock)
    const service = downstream(['fail', 'fail'])
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow(/service is down/)
    }
    expect(subject.report().state).toBe('closed')
    expect(subject.report().consecutiveFailures).toBe(2)
    expect(service.calls()).toBe(2)
  })

  it('opens on the third consecutive failure, and the number is the pinned one', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const subject = breaker(clock)
    const service = downstream(['fail'])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow(/service is down/)
    }
    expect(subject.report().state).toBe('open')
    expect(subject.report().consecutiveFailures).toBe(3)
  })

  it('counts CONSECUTIVE failures: one success in the middle resets the count', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const subject = breaker(clock)
    const service = downstream(['fail', 'fail', 'ok', 'fail', 'fail'])
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    await subject.run(service.call, NEVER_A_FAILURE)
    expect(subject.report().consecutiveFailures).toBe(0)
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    expect(subject.report().state).toBe('closed')
  })

  it('counts a 5xx answer as a failure, and a 4xx as an answer', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const subject = breaker(clock)
    const isFailure = (result: { status: number }): boolean => result.status >= 500
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await subject.run(async () => ({ status: 404 }), isFailure)
    }
    // Três `404` seguidos: o serviço respondeu três vezes. Um breaker que os
    // contasse abriria o circuito porque alguém digitou um identificador
    // errado — um amplificador de falha em vez de um contenedor.
    expect(subject.report().state).toBe('closed')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await subject.run(async () => ({ status: 503 }), isFailure)
    }
    expect(subject.report().state).toBe('open')
  })
})

describe('an open circuit short-circuits WITHOUT calling the service', () => {
  it('refuses without touching it, and the call counter is the proof', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const subject = breaker(clock)
    const service = downstream(['fail'])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    }
    expect(service.calls()).toBe(3)

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toBeInstanceOf(CircuitOpen)
    }
    // A ASSERÇÃO QUE IMPORTA: cinco chamadas depois, o serviço continua com
    // TRÊS. Sem esta linha, o teste passaria contra um breaker que chama o
    // serviço e descarta a resposta — que é exatamente um breaker que não faz
    // nada.
    expect(service.calls()).toBe(3)
    expect(subject.report().shortCircuited).toBe(5)
    expect(subject.report().attempted).toBe(3)
  })

  it('names the service and the count in the error, so a log says which circuit', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const subject = breaker(clock)
    const service = downstream(['fail'])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    }
    try {
      await subject.run(service.call, NEVER_A_FAILURE)
      throw new Error('expected the circuit to refuse')
    } catch (error) {
      expect(error).toBeInstanceOf(CircuitOpen)
      expect((error as CircuitOpen).service).toBe('laboratory')
      expect((error as CircuitOpen).consecutiveFailures).toBe(3)
    }
  })
})

describe('the half-open state, exercised with a counter and not with a sleep', () => {
  it('lets exactly ONE call through once the window has passed, and closes on success', async () => {
    // O relógio avança 2 s A CADA LEITURA e a janela aberta é de 3 s. As três
    // falhas são lidas em t=0, 2 e 4; a abertura fica marcada em t=4. A
    // tentativa seguinte (t=6) ainda está dentro da janela e é
    // curto-circuitada; a de depois (t=8) já passou dela. Nenhum milissegundo
    // de parede foi gasto, e os instantes são CONTADOS, não esperados.
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 2_000)
    const subject = breaker(clock, 3_000)
    const service = downstream(['fail', 'fail', 'fail', 'ok', 'ok'])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    }
    expect(subject.report().state).toBe('open')

    // Uma tentativa ainda dentro da janela: curto-circuito.
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toBeInstanceOf(CircuitOpen)
    expect(service.calls()).toBe(3)

    // A janela passou no relógio injetado. A próxima chamada ALCANÇA o
    // serviço, e como ele respondeu, o circuito fecha e a contagem zera.
    const answer = await subject.run(service.call, NEVER_A_FAILURE)
    expect(answer).toBe('answered')
    expect(service.calls()).toBe(4)
    expect(subject.report().state).toBe('closed')
    expect(subject.report().consecutiveFailures).toBe(0)
  })

  it('goes back to open on the FIRST failure of the trial call', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 2_000)
    const subject = breaker(clock, 3_000)
    const service = downstream(['fail'])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow()
    }
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toBeInstanceOf(CircuitOpen)
    // A tentativa do meio-aberto falha: volta a abrir, sem precisar de mais
    // duas falhas. É a diferença entre "meio-aberto" e "fechado de novo".
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toThrow(/service is down/)
    expect(subject.report().state).toBe('open')
    const callsBefore = service.calls()
    await expect(subject.run(service.call, NEVER_A_FAILURE)).rejects.toBeInstanceOf(CircuitOpen)
    expect(service.calls()).toBe(callsBefore)
  })
})

describe('one breaker per service, so one outage does not cut the others', () => {
  it('opens the laboratory circuit and leaves the EHR closed', async () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    const registry = new BreakerRegistry(clock, 3, 5_000)
    const broken = downstream(['fail'])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(registry.of('laboratory').run(broken.call, NEVER_A_FAILURE)).rejects.toThrow()
    }
    expect(registry.reports()['laboratory']?.state).toBe('open')
    const healthy = downstream(['ok'])
    await expect(registry.of('ehr').run(healthy.call, NEVER_A_FAILURE)).resolves.toBe('answered')
    expect(registry.reports()['ehr']?.state).toBe('closed')
  })

  it('hands back the same breaker for the same name', () => {
    const registry = new BreakerRegistry(CountingClock.from('2026-06-01T12:00:00.000Z', 1), 3, 5_000)
    expect(registry.of('ehr')).toBe(registry.of('ehr'))
  })

  it('refuses a threshold that is not a threshold', () => {
    const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
    expect(
      () => new CircuitBreaker({ name: 'x', clock, failureThreshold: 0, openForMilliseconds: 1 }),
    ).toThrow(/not a threshold/)
  })
})
