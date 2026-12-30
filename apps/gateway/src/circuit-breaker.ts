// O CIRCUIT BREAKER — por CONTAGEM, com relógio injetado, e ele muda de estado.
//
// A sétima armadilha do plano, por extenso: "circuit breaker que nunca abre.
// Fica no código, aparece no diagrama, nunca muda de estado." A defesa exigida
// é nominal — "teste que o força a abrir por contagem de falhas, assere que o
// estado aberto curto-circuita SEM chamar o serviço de baixo, e exercita o
// meio-aberto, tudo com relógio injetado e nenhum `sleep`".
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE CONTAGEM E NÃO TAXA.
//
// Uma taxa ("abra com 50% de falha") precisa de uma janela, e uma janela
// precisa de tempo — o que traria relógio de parede para dentro da regra de
// abertura e tornaria o teste dependente de quando as chamadas aconteceram.
// Contagem de falhas CONSECUTIVAS é decidível sem tempo nenhum, e o único
// lugar onde o tempo entra é o único onde ele é inevitável: quanto o circuito
// fica aberto antes de tentar de novo. Esse tempo vem do `Clock` INJETADO, e
// por isso o teste do meio-aberto é um contador avançando, não um `sleep`.
//
// ───────────────────────────────────────────────────────────────────────────
// O QUE É FALHA, E O QUE NÃO É.
//
// Falha é o serviço de baixo NÃO RESPONDER, ou responder 5xx. Um `403` ou um
// `404` são respostas: o serviço está de pé e disse não. Um breaker que
// contasse 4xx abriria porque alguém pediu um recurso inexistente — e aí ele
// seria um amplificador de falha em vez de um contenedor.
import type { Clock } from '@hospital/messaging'

export const BREAKER_STATES = ['closed', 'open', 'half_open'] as const
export type BreakerState = (typeof BREAKER_STATES)[number]

export class CircuitOpen extends Error {
  constructor(
    // `service` e não `name`: `Error` já tem `name`, e uma propriedade de
    // parâmetro com esse nome sobrescreveria o do erro — o `catch` deixaria de
    // conseguir distinguir este erro pelo nome dele.
    readonly service: string,
    readonly consecutiveFailures: number,
  ) {
    super(
      `the circuit to "${service}" is open after ${consecutiveFailures} consecutive failures, and ` +
        'this call was refused without reaching it. Failing fast is the point: a slow dependency ' +
        'that is allowed to be called is a slow dependency that takes the caller down with it.',
    )
    this.name = 'CircuitOpen'
  }
}

export interface CircuitBreakerOptions {
  readonly name: string
  readonly clock: Clock
  /** Quantas falhas CONSECUTIVAS abrem o circuito. */
  readonly failureThreshold: number
  /** Quanto tempo ele fica aberto antes de deixar passar uma tentativa. */
  readonly openForMilliseconds: number
}

export interface BreakerReport {
  readonly state: BreakerState
  readonly consecutiveFailures: number
  /** Quantas chamadas foram recusadas sem alcançar o serviço. É o que torna o curto-circuito asserível. */
  readonly shortCircuited: number
  /** Quantas chamadas chegaram ao serviço. */
  readonly attempted: number
}

export class CircuitBreaker {
  private state: BreakerState = 'closed'
  private failures = 0
  private openedAt = 0
  private shortCircuited = 0
  private attempted = 0

  constructor(private readonly options: CircuitBreakerOptions) {
    if (!Number.isInteger(options.failureThreshold) || options.failureThreshold < 1) {
      throw new Error(`a failure threshold of ${options.failureThreshold} is not a threshold`)
    }
  }

  report(): BreakerReport {
    return {
      state: this.state,
      consecutiveFailures: this.failures,
      shortCircuited: this.shortCircuited,
      attempted: this.attempted,
    }
  }

  /**
   * Roda a chamada, ou recusa sem chamar.
   *
   * `isFailure` é do CHAMADOR, e tem de ser: só o gateway sabe que um `404`
   * do Laboratório é uma resposta e um `502` é uma falha. Um breaker que
   * decidisse isso sozinho teria de conhecer o protocolo de quem o usa.
   */
  async run<T>(call: () => Promise<T>, isFailure: (result: T) => boolean): Promise<T> {
    const now = this.options.clock.now().getTime()
    if (this.state === 'open') {
      if (now - this.openedAt < this.options.openForMilliseconds) {
        this.shortCircuited += 1
        throw new CircuitOpen(this.options.name, this.failures)
      }
      // O MEIO-ABERTO: UMA tentativa passa. Se ela falhar, o circuito volta a
      // abrir e o relógio reinicia; se passar, o circuito fecha e a contagem
      // zera. Não há "metade das chamadas" — uma só, porque o que se está
      // testando é se o serviço voltou, e uma resposta já responde isso.
      this.state = 'half_open'
    }

    this.attempted += 1
    let result: T
    try {
      result = await call()
    } catch (error) {
      this.recordFailure(now)
      throw error
    }
    if (isFailure(result)) {
      this.recordFailure(now)
      return result
    }
    this.failures = 0
    this.state = 'closed'
    return result
  }

  private recordFailure(now: number): void {
    this.failures += 1
    if (this.state === 'half_open' || this.failures >= this.options.failureThreshold) {
      this.state = 'open'
      this.openedAt = now
    }
  }
}

/** Um breaker por serviço de baixo: um Laboratório fora do ar não corta o Prontuário. */
export class BreakerRegistry {
  private readonly breakers = new Map<string, CircuitBreaker>()

  constructor(
    private readonly clock: Clock,
    private readonly failureThreshold: number,
    private readonly openForMilliseconds: number,
  ) {}

  of(name: string): CircuitBreaker {
    const existing = this.breakers.get(name)
    if (existing !== undefined) return existing
    const created = new CircuitBreaker({
      name,
      clock: this.clock,
      failureThreshold: this.failureThreshold,
      openForMilliseconds: this.openForMilliseconds,
    })
    this.breakers.set(name, created)
    return created
  }

  reports(): Readonly<Record<string, BreakerReport>> {
    const reports: Record<string, BreakerReport> = {}
    for (const [name, breaker] of this.breakers) reports[name] = breaker.report()
    return reports
  }
}
