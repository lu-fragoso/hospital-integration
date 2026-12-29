// O RELÓGIO INJETADO, e o único lugar do repositório autorizado a ler o do
// sistema.
//
// A restrição global do plano: "todo serviço recebe um `Clock` por injeção; a
// implementação de produção lê o relógio do sistema, a de teste é um contador;
// nenhuma entidade de domínio chama o relógio diretamente". Sem isso nenhum
// teste de ordem é determinístico e nenhum `results.json` que leia do banco é
// estável entre duas execuções.
//
// `clock-is-the-only-source-of-time.spec.ts` varre `packages/messaging/src`,
// `apps/*/src` e `benchmark/**` atrás de `Date.now()` e de `new Date()` sem
// argumento, e aceita EXATAMENTE um arquivo: este. A varredura tem falha
// construída e controle, porque uma varredura que não consegue ficar vermelha
// é a forma mais barata de verde inútil.

/** O instante, como o resto do repositório o consome. */
export interface Clock {
  now(): Date
}

/**
 * ISO 8601 em UTC com milissegundos — exatamente o formato que
 * `@hospital/contracts` aceita em `envelope.occurredAt`. A conversão mora aqui
 * e não lá porque `contracts` não tem relógio nenhum, de propósito.
 */
export function isoUtc(instant: Date): string {
  return instant.toISOString()
}

/**
 * O relógio de produção. A ÚNICA chamada a `new Date()` sem argumento do
 * repositório inteiro, e a varredura citada acima é o que mantém isso
 * verdadeiro.
 */
export class SystemClock implements Clock {
  now(): Date {
    return new Date()
  }
}

/**
 * O relógio de teste: um CONTADOR, como o plano pede, e não um valor fixo.
 *
 * Um relógio fixo faria duas gravações sucessivas terem o mesmo instante, e um
 * teste que assere ordem por instante passaria por empate em vez de por
 * ordenação. Este avança um passo a cada leitura, e o passo é declarado.
 */
export class CountingClock implements Clock {
  private reading = 0

  constructor(
    private readonly start: Date,
    private readonly stepMilliseconds = 1_000,
  ) {
    if (!Number.isInteger(stepMilliseconds) || stepMilliseconds < 1) {
      throw new Error(`a clock step of ${stepMilliseconds} ms is not a step`)
    }
    if (Number.isNaN(start.getTime())) {
      throw new Error('a counting clock needs a real instant to start from')
    }
  }

  static from(isoInstant: string, stepMilliseconds?: number): CountingClock {
    const start = new Date(isoInstant)
    if (Number.isNaN(start.getTime())) {
      throw new Error(`"${isoInstant}" is not an instant`)
    }
    return new CountingClock(start, stepMilliseconds)
  }

  now(): Date {
    const instant = new Date(this.start.getTime() + this.reading * this.stepMilliseconds)
    this.reading += 1
    return instant
  }

  /** Quantas vezes o relógio foi lido. É o que torna o contador asserível. */
  get readings(): number {
    return this.reading
  }
}

/**
 * Qual relógio um processo usa, decidido numa função só.
 *
 * `HOSPITAL_CLOCK` ausente significa relógio do sistema — o padrão é o de
 * produção, nunca o de teste. O formato `fixed:<iso>` existe para o benchmark
 * da §7.3, que precisa que duas execuções produzam o mesmo `results.json`
 * byte a byte; ele está declarado no README daquele benchmark e em lugar
 * nenhum mais.
 */
export function clockFromEnvironment(value: string | undefined): Clock {
  if (value === undefined || value.trim().length === 0) return new SystemClock()
  const match = /^fixed:(.+)$/.exec(value.trim())
  if (match === null || match[1] === undefined) {
    throw new Error(
      `HOSPITAL_CLOCK must be absent (system clock) or "fixed:<ISO instant>", and "${value}" is ` +
        'neither. There is no third mode: a clock chosen by a typo would be the system clock ' +
        'pretending to be deterministic.',
    )
  }
  return CountingClock.from(match[1])
}
