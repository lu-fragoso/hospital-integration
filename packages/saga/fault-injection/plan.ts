// O PLANO DE INJEÇÃO DE FALHA — explícito, chaveado por `sagaId`, sem sorteio.
//
// O plano é literal: `{ sagaId, step, attempt, fault }`. Nada aqui decide
// sozinho; nada aqui chama `Math.random()`, `Date.now()` ou `setTimeout`. A
// proibição é do plano do projeto e a razão está escrita lá: "um injetor
// probabilístico produz uma suíte intermitente, e suíte intermitente é
// desligada em duas semanas". `fault-injection.spec.ts` varre este diretório
// inteiro procurando as três coisas e fica vermelho se alguma aparecer.
//
// CHAVEADO POR `sagaId`, e isso tem consequência prática: dois cenários
// rodando contra o mesmo processo não interferem um no outro. O plano de um
// não alcança o identificador do outro, e a contagem de tentativas é por
// `(sagaId, step)`.
//
// A TENTATIVA É CONTADA AQUI, NO LIMITE, e não pelo chamador. O número é "a
// quantas vezes ESTE limite já viu esta chamada" — que é a definição que faz
// sentido para quem está derrubando uma chamada, e é a que permite ao plano
// dizer "falhe a primeira e deixe a segunda passar". O mediador conta as
// tentativas DELE, no log de saga; os dois números respondem a perguntas
// diferentes e não precisam coincidir.
//
// LIGADO POR AMBIENTE. `HOSPITAL_FAULT_INJECTION=on` é o que o compose liga na
// sobreposição de desenvolvimento e a suíte liga nos processos que ela sobe.
// Com ele desligado, registrar um plano NÃO FAZ NADA — e é exatamente isso que
// o controle negativo de todo cenário de compensação usa: o mesmo cenário, o
// mesmo plano, a injeção desligada, e o estado final tem de ser o de sucesso.
import { isStepName, type StepName } from '../context.ts'

/**
 * As falhas que o injetor sabe produzir.
 *
 * Uma só, e ela é a que o plano pede: "fazer a chamada falhar COMO A REDE
 * FALHARIA (erro `UNAVAILABLE`, mensagem rejeitada)". Acrescentar variedade
 * aqui — latência, corrupção, resposta parcial — seria construir um simulador
 * de rede para exercitar um caminho que já é exercitado.
 */
export const FAULT_KINDS = ['unavailable'] as const

export type FaultKind = (typeof FAULT_KINDS)[number]

export interface FaultPlanEntry {
  readonly sagaId: string
  readonly step: StepName
  /** Qual tentativa derrubar. 1 é a primeira. */
  readonly attempt: number
  readonly fault: FaultKind
}

export class InvalidFaultPlan extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidFaultPlan'
  }
}

/** A falha que o limite de transporte produz. Ela imita a rede, nunca o domínio. */
export class InjectedTransportFault extends Error {
  constructor(
    readonly step: StepName,
    readonly sagaId: string,
    readonly attempt: number,
    readonly boundary: string,
  ) {
    super(
      `${step} of ${sagaId} was made UNAVAILABLE at the ${boundary} boundary on attempt ` +
        `${attempt}, by the fault plan registered for that saga. This is what the network ` +
        'failing looks like to the caller: the command never reached the service.',
    )
    this.name = 'InjectedTransportFault'
  }
}

export function faultInjectionEnabledIn(
  environment: Readonly<Record<string, string | undefined>>,
): boolean {
  return environment['HOSPITAL_FAULT_INJECTION'] === 'on'
}

/**
 * Lê um plano vindo de JSON, recusando o que não é plano.
 *
 * Um passo que não existe é o erro que mais importa: ele faria a injeção
 * simplesmente nunca acontecer, e o cenário passaria verde por nunca ter
 * falhado. Aqui ele para, nomeando o que foi escrito.
 */
export function parseFaultPlan(raw: unknown): readonly FaultPlanEntry[] {
  if (!Array.isArray(raw)) {
    throw new InvalidFaultPlan('a fault plan is an array of entries')
  }
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new InvalidFaultPlan(`entry ${index} is not an object`)
    }
    const fields = entry as Record<string, unknown>
    const sagaId = fields['sagaId']
    const step = fields['step']
    const attempt = fields['attempt']
    const fault = fields['fault']
    if (typeof sagaId !== 'string' || sagaId.trim().length === 0) {
      throw new InvalidFaultPlan(`entry ${index} has no sagaId; a plan is keyed by saga`)
    }
    if (typeof step !== 'string' || !isStepName(step)) {
      throw new InvalidFaultPlan(
        `entry ${index} names step ${JSON.stringify(step)}, which is not one of the seven. A ` +
          'misspelled step would make the injection silently never happen.',
      )
    }
    if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) {
      throw new InvalidFaultPlan(`entry ${index} must name an attempt number starting at 1`)
    }
    if (typeof fault !== 'string' || !(FAULT_KINDS as readonly string[]).includes(fault)) {
      throw new InvalidFaultPlan(
        `entry ${index} asks for fault ${JSON.stringify(fault)}; this injector produces ` +
          `${FAULT_KINDS.join(', ')} and nothing else`,
      )
    }
    return { sagaId, step, attempt, fault: fault as FaultKind }
  })
}

function keyOf(sagaId: string, step: StepName): string {
  return `${sagaId}:${step}`
}

/**
 * O plano em vigor NESTE PROCESSO.
 *
 * Em memória, e de propósito: ele é configuração de cenário, não dado de
 * domínio. Persisti-lo o faria entrar em artefato versionado pela porta dos
 * fundos — e um plano de falha sobrevivendo a um reinício é a última coisa que
 * se quer num ambiente onde ele está ligado.
 */
export class FaultPlan {
  private readonly entries: FaultPlanEntry[] = []
  private readonly attempts = new Map<string, number>()

  constructor(readonly enabled: boolean) {}

  register(entries: readonly FaultPlanEntry[]): void {
    this.entries.push(...entries)
  }

  /** Esquece o plano de uma saga, ou o plano inteiro. */
  clear(sagaId?: string): void {
    const remaining =
      sagaId === undefined ? [] : this.entries.filter((entry) => entry.sagaId !== sagaId)
    this.entries.length = 0
    this.entries.push(...remaining)
    if (sagaId === undefined) {
      this.attempts.clear()
      return
    }
    for (const key of [...this.attempts.keys()]) {
      if (key.startsWith(`${sagaId}:`)) this.attempts.delete(key)
    }
  }

  get registered(): readonly FaultPlanEntry[] {
    return this.entries
  }

  /** Quantas vezes este limite já viu `(sagaId, step)`. */
  attemptsSeen(sagaId: string, step: StepName): number {
    return this.attempts.get(keyOf(sagaId, step)) ?? 0
  }

  /**
   * A pergunta que todo limite de transporte faz: derrubo esta chamada?
   *
   * Com a injeção desligada ela responde `null` SEM CONTAR a tentativa. Um
   * contador que avançasse com a injeção desligada faria o controle negativo
   * diferir do cenário em mais do que uma coisa.
   */
  shouldFail(sagaId: string, step: StepName): { attempt: number; fault: FaultKind } | null {
    if (!this.enabled) return null
    const key = keyOf(sagaId, step)
    const attempt = (this.attempts.get(key) ?? 0) + 1
    this.attempts.set(key, attempt)
    const planned = this.entries.find(
      (entry) => entry.sagaId === sagaId && entry.step === step && entry.attempt === attempt,
    )
    if (planned === undefined) return null
    return { attempt, fault: planned.fault }
  }
}
