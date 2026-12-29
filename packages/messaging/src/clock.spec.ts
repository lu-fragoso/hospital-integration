// O relógio injetado, e a varredura que o mantém sendo o único.
//
// A regra global do plano: "nenhuma entidade de domínio chama o relógio
// diretamente". A forma de ela continuar verdadeira não é disciplina — é uma
// varredura que fica vermelha quando um `Date.now()` novo aparece em qualquer
// lugar de `packages/`, `apps/` ou `benchmark/`.
//
// A varredura tem FALHA CONSTRUÍDA e CONTROLE, nesta ordem de importância:
// sem a falha construída, um regex que parasse de casar devolveria zero
// ocorrências e o teste passaria verde tendo lido tudo e visto nada.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CountingClock, SystemClock, clockFromEnvironment, isoUtc } from './clock.ts'

describe('the counting clock is a counter, not a frozen instant', () => {
  it('advances by a declared step on every reading', () => {
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z', 1_000)
    expect(isoUtc(clock.now())).toBe('2026-03-01T09:00:00.000Z')
    expect(isoUtc(clock.now())).toBe('2026-03-01T09:00:01.000Z')
    expect(isoUtc(clock.now())).toBe('2026-03-01T09:00:02.000Z')
    expect(clock.readings).toBe(3)
  })

  it('never returns the same instant twice, which is what a frozen clock would do', () => {
    // Um relógio fixo faria duas gravações sucessivas empatarem, e um teste
    // que assere ordem por instante passaria por empate em vez de por ordem.
    const clock = CountingClock.from('2026-03-01T09:00:00.000Z')
    const readings = [clock.now(), clock.now(), clock.now()].map((instant) => isoUtc(instant))
    expect(new Set(readings).size).toBe(3)
  })

  it('refuses a step that is not a step and an instant that is not an instant', () => {
    expect(() => CountingClock.from('2026-03-01T09:00:00.000Z', 0)).toThrow(/not a step/)
    expect(() => CountingClock.from('not an instant')).toThrow(/is not an instant/)
  })
})

describe('the clock a process uses is chosen in one function', () => {
  it('defaults to the system clock when the variable is absent or blank', () => {
    expect(clockFromEnvironment(undefined)).toBeInstanceOf(SystemClock)
    expect(clockFromEnvironment('   ')).toBeInstanceOf(SystemClock)
  })

  it('builds a counting clock from "fixed:<iso>"', () => {
    const clock = clockFromEnvironment('fixed:2026-03-01T09:00:00.000Z')
    expect(clock).toBeInstanceOf(CountingClock)
    expect(isoUtc(clock.now())).toBe('2026-03-01T09:00:00.000Z')
  })

  it('refuses anything else instead of silently falling back to the system clock', () => {
    // O modo de falha que esta linha fecha: um erro de digitação devolveria o
    // relógio do sistema, e a medição que PEDIU um relógio fixo mediria com
    // instantes reais sem ninguém notar.
    expect(() => clockFromEnvironment('frozen:2026-03-01')).toThrow(/must be absent/)
    expect(() => clockFromEnvironment('fixed:')).toThrow()
  })
})

// ───────────────────────────────────────────────────────────────────────────
// A varredura.

const REPOSITORY_ROOT = process.cwd()

/** Os diretórios de código de aplicação. A prosa e as fixtures ficam de fora. */
const SCANNED_DIRECTORIES = ['packages', 'apps', 'benchmark'] as const

/**
 * Os arquivos em que o texto pode aparecer, cada um com a sua razão.
 *
 * Lista LITERAL. Quando um quarto aparecer, ele entra aqui num diff que alguém
 * revisa — que é a diferença entre uma exceção e um descuido.
 *
 *   `clock.ts`        — a implementação de produção. É ela a exceção.
 *   `clock.spec.ts`   — esta varredura: ela PRECISA conter os padrões.
 *   `events.spec.ts`  — a varredura mais estreita que a Fase 0 escreveu sobre
 *                       `packages/contracts`, pelo mesmo motivo.
 */
const ALLOWED = [
  'packages/contracts/events.spec.ts',
  'packages/messaging/src/clock.spec.ts',
  'packages/messaging/src/clock.ts',
] as const

/**
 * `Date.now()` e `new Date()` SEM argumento.
 *
 * `new Date(x)` é conversão e é legítima em toda parte; `new Date()` é leitura
 * de relógio. O regex distingue os dois pelo parêntese vazio.
 */
const CLOCK_READS = [
  { name: 'Date.now()', pattern: /\bDate\s*\.\s*now\s*\(/ },
  { name: 'new Date()', pattern: /\bnew\s+Date\s*\(\s*\)/ },
] as const

/**
 * Tira comentários antes de varrer.
 *
 * Sem isto, um COMENTÁRIO que explica a proibição — e há dois no repositório,
 * um em `packages/contracts/src/envelope.ts` e outro no agregado portado, que
 * é byte a byte igual ao do `clean-vs-ddd` e não pode ser editado aqui — seria
 * contado como violação. Um guarda que pune a prosa correta é desligado em
 * duas semanas, e um guarda desligado não guarda nada.
 *
 * Literais de regex NÃO são tirados, de propósito: um padrão escrito em código
 * é código, e os arquivos que legitimamente o contêm estão nomeados na lista
 * acima em vez de serem perdoados por uma regra genérica.
 */
export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\r\n]*/g, '$1 ')
}

function sourceFiles(directory: string): readonly string[] {
  const found: string[] = []
  const walk = (absolute: string): void => {
    for (const entry of readdirSync(absolute).sort()) {
      const child = join(absolute, entry)
      if (statSync(child).isDirectory()) {
        if (entry === 'node_modules') continue
        walk(child)
        continue
      }
      if (child.endsWith('.ts')) found.push(child)
    }
  }
  walk(join(REPOSITORY_ROOT, directory))
  return found
}

const scanned = SCANNED_DIRECTORIES.flatMap((directory) => sourceFiles(directory))

describe('the injected clock is the only source of time', () => {
  it('scans a floor of files, so a broken walk cannot pass green on nothing', () => {
    // Sem este piso, um `readdirSync` que deixasse de encontrar os diretórios
    // devolveria zero arquivos e a varredura abaixo seria verde sem ter lido
    // uma linha. O número sobe com o repositório; o que ele impede é o zero.
    expect(scanned.length).toBeGreaterThan(40)
  })

  it('finds a clock read only in the files that are declared', () => {
    const offenders = scanned
      .filter((file) => {
        const text = stripComments(readFileSync(file, 'utf8'))
        return CLOCK_READS.some((read) => read.pattern.test(text))
      })
      .map((file) => relative(REPOSITORY_ROOT, file).split('\\').join('/'))
    expect(offenders).toEqual([...ALLOWED])
  })

  it('CONSTRUCTED FAILURE: the patterns do catch a clock read', () => {
    // Sem isto, o teste acima passaria igualmente com um regex que nunca casa
    // — a forma mais barata de um guarda virar decoração.
    expect(CLOCK_READS.some((read) => read.pattern.test('const t = Date.now()'))).toBe(true)
    expect(CLOCK_READS.some((read) => read.pattern.test('const t = new Date()'))).toBe(true)
    expect(CLOCK_READS.some((read) => read.pattern.test('const t = new  Date(  )'))).toBe(true)
  })

  it('CONSTRUCTED FAILURE: a clock read survives the comment stripping', () => {
    const code = ['// explica a regra', 'const t = Date.now()'].join('\n')
    expect(CLOCK_READS.some((read) => read.pattern.test(stripComments(code)))).toBe(true)
  })

  it('CONTROL: a comment explaining the ban is not a violation of it', () => {
    // Os dois comentários reais do repositório, abreviados. Sem este controle,
    // a varredura ficaria vermelha sobre prosa correta e alguém a desligaria.
    const lineComment = ['// `new Date()` sem argumento esta proibido', 'const x = 1'].join('\n')
    const blockComment = ['/* o arquivo nao contem Date.now( */', 'const y = 2'].join('\n')
    expect(CLOCK_READS.some((read) => read.pattern.test(stripComments(lineComment)))).toBe(false)
    expect(CLOCK_READS.some((read) => read.pattern.test(stripComments(blockComment)))).toBe(false)
  })

  it('CONTROL: the stripping does not eat a URL, which contains two slashes', () => {
    // `https://x` tem `//` dentro. Um regex de comentário que não olhasse o
    // caractere anterior apagaria o resto da linha — e, com ela, a leitura de
    // relógio que viesse depois.
    const code = "const url = 'https://example.invalid' ; const t = Date.now()"
    expect(CLOCK_READS.some((read) => read.pattern.test(stripComments(code)))).toBe(true)
  })

  it('CONTROL: the patterns do not fire on a conversion, which is legitimate everywhere', () => {
    // O outro lado da falha construída: `new Date(iso)` converte, não lê o
    // relógio. Sem este controle, a correção óbvia para o falso positivo seria
    // proibir conversão de data no repositório inteiro.
    expect(CLOCK_READS.some((read) => read.pattern.test("new Date('2026-01-01')"))).toBe(false)
    expect(CLOCK_READS.some((read) => read.pattern.test('new Date(epoch * 1000)'))).toBe(false)
  })
})
