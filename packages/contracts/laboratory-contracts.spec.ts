// OS DOIS CONTRATOS NOVOS DA FASE 3: o SDL do GraphQL e as mensagens do
// WebSocket.
//
// Eles moram em `packages/contracts` pela mesma razão do `.proto`: contrato é
// o que dois lados concordam, e um contrato guardado dentro de um dos lados é
// implementação. O que este arquivo guarda é a parte que o compilador não
// alcança — o SDL é TEXTO, lido do disco em runtime, e um `enum` dele pode
// divergir da constante TypeScript sem nada ficar vermelho.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  loadLaboratorySdl,
  parseServerMessage,
  parseSubscribeCommand,
  ContractViolation,
  EVENT_TYPES,
  EXAM_RESULT_READY,
  EXAM_STATUSES,
  LABORATORY_GRAPHQL_PATH,
  LABORATORY_SDL_PATH,
  SPECIMENS,
  SUBSCRIBE,
  SUBSCRIPTION_CONFIRMED,
} from './index.ts'

const REPOSITORY_ROOT = process.cwd()
const sdl = loadLaboratorySdl()

/** Os valores de um `enum` do SDL, extraídos do TEXTO. */
function enumValues(name: string): readonly string[] {
  const match = new RegExp(`enum ${name} \\{([^}]*)\\}`).exec(sdl)
  if (match === null) throw new Error(`the SDL has no enum ${name}`)
  return (match[1] ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

describe('the SDL and the TypeScript constants describe the same sets', () => {
  it('extracts a floor of values, so a broken reader cannot pass green on nothing', () => {
    // Sem o piso, um regex que parasse de casar devolveria lista vazia e as
    // comparações seguintes seriam verdes contra nada.
    expect(enumValues('ExamStatus').length).toBeGreaterThanOrEqual(2)
    expect(enumValues('Specimen').length).toBeGreaterThanOrEqual(2)
  })

  it('agrees on the exam statuses and on the specimens', () => {
    expect(enumValues('ExamStatus')).toEqual([...EXAM_STATUSES])
    expect(enumValues('Specimen')).toEqual([...SPECIMENS])
  })

  it('CONSTRUCTED FAILURE: the reader notices a value that is only in the SDL', () => {
    const pretend = 'enum ExamStatus {\n  collected\n  resulted\n  lost\n}'
    const match = /enum ExamStatus \{([^}]*)\}/.exec(pretend)
    const values = (match?.[1] ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
    expect(values).not.toEqual([...EXAM_STATUSES])
    expect(values).toContain('lost')
  })

  it('has no Mutation type, because the commands are REST', () => {
    // "Superfície de API divergindo entre transportes" é a quarta falha deste
    // projeto. A forma de não cometê-la de novo é não ter a segunda
    // superfície — e isso é verificável, não combinado.
    expect(sdl).not.toMatch(/\btype Mutation\b/)
    expect(sdl).not.toMatch(/\btype Subscription\b/)
    expect(sdl).toMatch(/\btype Query\b/)
  })

  it('serves on exactly one path', () => {
    expect(LABORATORY_GRAPHQL_PATH).toBe('/graphql')
  })
})

describe('the contract reaches runtime, which is a packaging problem', () => {
  it('is read from disk, so the image has to carry it', () => {
    expect(LABORATORY_SDL_PATH).toMatch(/graphql[\\/]laboratory\.graphql$/)
    expect(loadLaboratorySdl()).toBe(readFileSync(LABORATORY_SDL_PATH, 'utf8'))
  })

  it('is copied into the image, and the image ignore list does not exclude it', () => {
    // A LIÇÃO DO `.proto`, QUE JÁ CUSTOU CARO: um contrato lido em runtime
    // some da imagem quando a cópia é seletiva demais, e a falha aparece no
    // BOOT, dentro do container — não no build e não na suíte. Este guarda é
    // o que a traz para a suíte.
    const dockerfile = readFileSync(join(REPOSITORY_ROOT, 'Dockerfile'), 'utf8')
    expect(dockerfile).toMatch(/^COPY packages \.\/packages$/m)

    const ignored = readFileSync(join(REPOSITORY_ROOT, '.dockerignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'))
    // `*.md` está na lista e `.graphql` não pode estar: os dois são texto, e
    // só um deles é lido pelo processo.
    expect(ignored).toContain('*.md')
    expect(ignored.some((line) => line.includes('graphql'))).toBe(false)
    expect(ignored.some((line) => line.includes('proto'))).toBe(false)
  })
})

describe('the websocket messages, parsed on both sides', () => {
  it('reads the one command the socket takes', () => {
    expect(parseSubscribeCommand({ type: SUBSCRIBE, patientId: 'PAT-0001' })).toEqual({
      type: 'subscribe',
      patientId: 'PAT-0001',
    })
  })

  it('refuses anything else, and says what it expected', () => {
    expect(() => parseSubscribeCommand({ type: 'unsubscribe', patientId: 'PAT-0001' })).toThrow(
      ContractViolation,
    )
    expect(() => parseSubscribeCommand({ type: SUBSCRIBE })).toThrow(/patientId/)
    expect(() => parseSubscribeCommand('subscribe')).toThrow(ContractViolation)
  })

  it('reads the three messages the server sends', () => {
    expect(parseServerMessage({ type: SUBSCRIPTION_CONFIRMED, patientId: 'PAT-0001' })).toEqual({
      type: 'subscribed',
      patientId: 'PAT-0001',
    })
    expect(
      parseServerMessage({
        type: EXAM_RESULT_READY,
        examId: 'EXM-00001',
        patientId: 'PAT-0001',
        panelCode: 'PNL-0001',
        reportId: 'RPT-00001',
        status: 'resulted',
      }),
    ).toEqual({
      type: 'exam.result.ready',
      examId: 'EXM-00001',
      patientId: 'PAT-0001',
      panelCode: 'PNL-0001',
      reportId: 'RPT-00001',
      status: 'resulted',
    })
    expect(parseServerMessage({ type: 'error', message: 'no' })).toEqual({
      type: 'error',
      message: 'no',
    })
  })

  it('refuses a status the SDL does not know, on the wire too', () => {
    expect(() =>
      parseServerMessage({
        type: EXAM_RESULT_READY,
        examId: 'EXM-00001',
        patientId: 'PAT-0001',
        panelCode: 'PNL-0001',
        reportId: 'RPT-00001',
        status: 'lost',
      }),
    ).toThrow(ContractViolation)
    expect(() => parseServerMessage({ type: 'whatever' })).toThrow(/is not a message this socket/)
  })
})

describe('"result ready" is deliberately NOT an AMQP event, and two other exam facts are', () => {
  it('is absent from EVENT_TYPES, and that absence is a decision', () => {
    // `EVENT_TYPES` é o conjunto dos fatos que atravessam o exchange ENTRE
    // SERVIÇOS, e `benchmark/saga-debuggability/graph.ts` exige um publicador
    // por tipo e lista os que ninguém assina. O assinante de "resultado
    // pronto" é um CLIENTE. Declará-lo ali poria no grafo da saga uma aresta
    // que não existe e o listaria como evento sem assinante — um número
    // publicado que mentiria sobre o sistema.
    //
    // Este teste existe para que acrescentá-lo seja um ato deliberado, com
    // esta asserção no diff, em vez de um acréscimo que passa despercebido.
    expect([...EVENT_TYPES]).not.toContain(EXAM_RESULT_READY)
    expect(EVENT_TYPES).toHaveLength(13)
  })

  it('A CLAIM THAT DIED: "no exam fact crosses the exchange" was true until phase 4', () => {
    // A asserção anterior era
    //   `EVENT_TYPES.every((type) => !type.startsWith('exam.'))`
    // e ela foi APAGADA porque virou falsa, não porque incomodou. O modelo de
    // leitura precisa dos exames e consome do broker; dois fatos do
    // Laboratório atravessam o exchange desde a Fase 4.
    //
    // O que SOBREVIVE da decisão original é a parte que a sustentava: o fato
    // empurrado a um CLIENTE continua fora. A linha abaixo é a versão honesta
    // da anterior — os eventos de exame que existem são EXATAMENTE os dois que
    // uma projeção precisa, e `exam.result.ready` não é um deles.
    expect(EVENT_TYPES.filter((eventType) => eventType.startsWith('exam.'))).toEqual([
      'exam.requested',
      'exam.reported',
    ])
    expect(EXAM_RESULT_READY).toBe('exam.result.ready')
  })
})
