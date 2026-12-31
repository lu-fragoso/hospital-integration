// O GRAPHQL DO LABORATÓRIO, contra um servidor de pé e um banco de verdade.
//
// Três coisas são provadas aqui, e cada uma existe por causa de um erro
// concreto que alguém já cometeu:
//
//   1. **A visão composta responde numa ida só** — exame, painel, analitos,
//      laudo e medições. É a decisão da §7.1, e ela só significa alguma coisa
//      se a resposta de verdade trouxer os cinco níveis.
//   2. **HTTP 200 NÃO É SUCESSO.** Uma consulta apontada para um registro
//      inexistente volta `200` com `data.exam: null`; um resolver que lança
//      volta `200` com `errors`. O repositório irmão publicou um número
//      medido num caminho de erro por causa disso. O cliente deste
//      repositório recusa, e aqui há a falha construída dos dois lados.
//   3. **O DataLoader está lotando de verdade.** O serviço nasceu com ele por
//      causa do N+1 que o irmão mediu; este arquivo prova que o que está
//      ligado aqui é o que diz ser, comparando o contador de chamadas do
//      repositório com os loaders ligados e desligados — mesmo esquema, mesmos
//      resolvers, mesmo banco.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { localEnvironment, resetToSeed } from '@hospital/persistence'
import { closeServer, listen, CountingClock, SequenceIdFactory } from '@hospital/messaging'
import { loadLaboratorySdl, LABORATORY_SDL_PATH } from '@hospital/contracts'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { Buffer } from 'node:buffer'
import { openLaboratoryDatabase } from './database.ts'
import { createGraphQLEndpoint, type GraphQLEndpoint } from './graphql-server.ts'
import { graphqlPost, graphqlQuery, GraphQLRefused } from './client.ts'
import { requestExam } from './exam-request.ts'
import { COMPOSED_EXAM_LIST_QUERY, COMPOSED_EXAM_QUERY } from '../index.ts'

const environment = localEnvironment()
const connection = openLaboratoryDatabase(environment)

/**
 * DOIS ENDPOINTS SOBRE O MESMO BANCO: um com os loaders ligados, outro com
 * eles desligados.
 *
 * É a construção que torna a comparação uma comparação. Se o braço "sem
 * loader" fosse outro código — um resolver escrito à mão, um atalho — a
 * diferença medida seria a dos dois códigos, não a dos loaders.
 */
let withLoaders: GraphQLEndpoint
let withoutLoaders: GraphQLEndpoint
let loaded = ''
let plain = ''

/** O relógio é de teste e os identificadores saem da sequência do banco. */
const commandDependencies = {
  database: connection.database,
  clock: CountingClock.from('2026-03-01T09:00:00.000Z'),
  examIds: new SequenceIdFactory('exam_number', 'EXM-', 5),
  eventIds: new SequenceIdFactory('event_number', 'EVT-LAB-', 5),
}

async function listExams(baseUrl: string): Promise<{ readonly exams: readonly unknown[] }> {
  return graphqlQuery<{ exams: readonly unknown[] }>(baseUrl, COMPOSED_EXAM_LIST_QUERY, {
    patientId: 'PAT-0001',
  })
}

/** Quantas idas ao banco a ÚLTIMA requisição daquele endpoint custou. */
function callsOf(endpoint: GraphQLEndpoint): number {
  const repository = endpoint.lastRepository()
  if (repository === null) throw new Error('no request has been served by this endpoint yet')
  return repository.calls
}

beforeAll(async () => {
  await resetToSeed(environment)
  withLoaders = await createGraphQLEndpoint(connection.database)
  withoutLoaders = await createGraphQLEndpoint(connection.database, {
    loaders: { enabled: false },
  })
  // Porta 0: o sistema operacional escolhe. Uma porta fixa aqui colidiria com
  // o `docker compose` de quem roda a suíte com ele de pé.
  loaded = `http://127.0.0.1:${(await listen(withLoaders.server, 0)).port}`
  plain = `http://127.0.0.1:${(await listen(withoutLoaders.server, 0)).port}`
})

afterAll(async () => {
  await withLoaders.stop()
  await closeServer(withLoaders.server)
  await withoutLoaders.stop()
  await closeServer(withoutLoaders.server)
  await connection.database.destroy()
  await resetToSeed(environment)
})

describe('the schema is read from the contract directory, at boot', () => {
  it('loads the SDL from packages/contracts and not from a string in the code', () => {
    // A LIÇÃO DO `.proto`, repetida: o contrato é lido do DISCO em runtime, e
    // é por isso que o `Dockerfile` precisa copiar `packages/`. A falha de não
    // copiar aparece no BOOT, dentro do container, e não no build.
    expect(LABORATORY_SDL_PATH).toMatch(/contracts[\\/]graphql[\\/]laboratory\.graphql$/)
    expect(loadLaboratorySdl()).toBe(readFileSync(LABORATORY_SDL_PATH, 'utf8'))
    expect(loadLaboratorySdl()).toContain('type Query')
  })

  it('serves nothing outside its one path', async () => {
    const response = await fetch(`${loaded}/exams`, { method: 'POST' })
    expect(response.status).toBe(404)
    expect(await response.text()).toContain('NoSuchRoute')
  })
})

describe('the composed view of an exam, in one round trip', () => {
  it('brings exam, panel, analytes, report and measurements together', async () => {
    const answer = await graphqlQuery<{
      exam: {
        id: string
        patientId: string
        status: string
        panel: { code: string; name: string; specimen: string; analytes: { code: string }[] }
        report: {
          id: string
          signedBy: string
          measurements: {
            value: string
            withinReferenceRange: boolean
            analyte: { code: string }
          }[]
        }
      }
    }>(loaded, COMPOSED_EXAM_QUERY, { id: 'EXM-00001' })

    expect(answer.exam.id).toBe('EXM-00001')
    expect(answer.exam.patientId).toBe('PAT-0001')
    expect(answer.exam.status).toBe('resulted')
    expect(answer.exam.panel.code).toBe('PNL-0001')
    expect(answer.exam.panel.analytes.map((analyte) => analyte.code)).toEqual([
      'ANA-0001',
      'ANA-0002',
    ])
    expect(answer.exam.report.id).toBe('RPT-00001')
    expect(answer.exam.report.measurements.map((measurement) => measurement.analyte.code)).toEqual([
      'ANA-0001',
      'ANA-0002',
    ])
    // VALOR LITERAL, nunca desigualdade: o decimal chega como o banco o
    // escreveu, e é isso que `numeric` exato significa aqui.
    expect(answer.exam.report.measurements[0]?.value).toBe('13.500')
    expect(answer.exam.report.measurements[0]?.withinReferenceRange).toBe(true)
  })

  it('leaves report null while the exam is only collected', async () => {
    const answer = await graphqlQuery<{ exam: { status: string; report: unknown } }>(
      loaded,
      COMPOSED_EXAM_QUERY,
      { id: 'EXM-00002' },
    )
    expect(answer.exam.status).toBe('collected')
    expect(answer.exam.report).toBeNull()
  })

  it('answers the reference range comparison as a decimal, not as a float', async () => {
    // `13.500` dentro de `[12.000, 16.000]`. A comparação é de `bigint`
    // escalado — ver `compareDecimal` — e o valor publicado é o texto do
    // banco, não um `number` reconvertido.
    const answer = await graphqlQuery<{
      exam: { report: { measurements: { value: string; withinReferenceRange: boolean }[] } }
    }>(loaded, COMPOSED_EXAM_QUERY, { id: 'EXM-00001' })
    expect(answer.exam.report.measurements.map((measurement) => measurement.value)).toEqual([
      '13.500',
      '7.200',
    ])
    expect(
      answer.exam.report.measurements.every((measurement) => measurement.withinReferenceRange),
    ).toBe(true)
  })
})

describe('HTTP 200 is not success, and the client refuses on the body', () => {
  it('answers 200 with a null exam when the identifier does not exist', async () => {
    // A ARMADILHA, EXERCITADA. O repositório irmão publicou um número medido
    // num caminho de erro porque conferiu o status. Aqui o status é 200 e a
    // resposta é vazia — as duas coisas ao mesmo tempo.
    const raw = await graphqlPost(loaded, COMPOSED_EXAM_QUERY, { id: 'EXM-99999' })
    expect(raw.status).toBe(200)
    expect(raw.body.data).toEqual({ exam: null })
    expect(raw.body.errors).toBeUndefined()
  })

  it('answers 200 with errors when the database is gone, and the client refuses it', async () => {
    // A FALHA CONSTRUÍDA, E ELA É A FORMA DE PRODUÇÃO DESTE ERRO: o banco
    // não atende. Este endpoint aponta para uma porta em que não há Postgres
    // nenhum, o resolver rejeita, e o GraphQL responde **HTTP 200** com
    // `errors` e `data` nulo. Um cliente que confira o status chamaria isso de
    // sucesso — e publicaria um número medido num caminho de erro, que é
    // exatamente o que aconteceu no repositório irmão.
    const broken = openLaboratoryDatabase({ ...environment, POSTGRES_PORT: '45999' })
    const endpoint = await createGraphQLEndpoint(broken.database)
    const url = `http://127.0.0.1:${(await listen(endpoint.server, 0)).port}`
    try {
      const raw = await graphqlPost(url, COMPOSED_EXAM_LIST_QUERY, { patientId: 'PAT-0001' })
      expect(raw.status).toBe(200)
      expect(raw.body.errors ?? []).not.toHaveLength(0)
      await expect(
        graphqlQuery(url, COMPOSED_EXAM_LIST_QUERY, { patientId: 'PAT-0001' }),
      ).rejects.toThrow(GraphQLRefused)
    } finally {
      await endpoint.stop()
      await closeServer(endpoint.server)
      await broken.database.destroy()
    }
  })

  it('CONSTRUCTED FAILURE: a status-only check would call the error path a success', () => {
    // A falha construída, escrita como asserção: se a regra fosse o status,
    // uma resposta de erro passaria. É por isso que `graphqlQuery` olha o
    // corpo.
    const errorResponse = { status: 200, body: { errors: [{ message: 'boom' }] } }
    expect(errorResponse.status === 200).toBe(true)
    expect((errorResponse.body.errors ?? []).length > 0).toBe(true)
  })

  it('refuses a body that carries neither data nor errors', async () => {
    // O TERCEIRO CASO, que não é nem 200-com-erro nem erro de status: um corpo
    // que não é resposta de GraphQL nenhuma. Sem esta checagem `graphqlQuery`
    // devolveria `undefined` tipado como o resultado — e o chamador leria
    // campos de `undefined` sem nunca saber que a resposta era vazia.
    //
    // O servidor de uma linha é deliberado: nenhum endpoint de verdade produz
    // este corpo, e a checagem existe justamente para o dia em que um
    // intermediário produzir.
    const impostor = createServer((_request, response) => {
      const payload = Buffer.from('{}', 'utf8')
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(payload.byteLength),
      })
      response.end(payload)
    })
    const url = `http://127.0.0.1:${(await listen(impostor, 0)).port}`
    try {
      await expect(graphqlQuery(url, '{ __typename }')).rejects.toThrow(/no "data" and no "errors"/)
    } finally {
      await closeServer(impostor)
    }
  })
})

describe('the DataLoader is batching, and the N+1 is real without it', () => {
  it('costs the same number of repository calls for two exams and for ten', async () => {
    // A PROPRIEDADE QUE DEFINE UM LOADER: o custo não cresce com o tamanho da
    // lista. Medir num tamanho só não provaria isso — provaria apenas que
    // dois números são diferentes.
    const atTwo = await listExams(loaded)
    expect(atTwo.exams).toHaveLength(2)
    const callsAtTwo = callsOf(withLoaders)

    await addExams(3, 'PNL-0002')
    const atFive = await listExams(loaded)
    expect(atFive.exams).toHaveLength(5)
    const callsAtFive = callsOf(withLoaders)

    await addExams(5, 'PNL-0001')
    const atTen = await listExams(loaded)
    expect(atTen.exams).toHaveLength(10)
    const callsAtTen = callsOf(withLoaders)

    expect([callsAtTwo, callsAtFive, callsAtTen]).toEqual([6, 6, 6])
  })

  it('costs three more calls per exam without the loaders', async () => {
    // O MESMO ESQUEMA, OS MESMOS RESOLVERS, O MESMO BANCO. A única diferença é
    // `enabled: false` nos loaders — lote e memória desligados, que é o que
    // "sem loader" significa (ver `LoaderOptions`).
    //
    // Os literais vêm da forma da consulta: `1` chamada para a lista, `3` por
    // exame (painel, analitos do painel e laudo), `1` para as medições do
    // único laudo e `2` para os analitos das duas medições. Para N exames:
    // 3N + 4.
    await resetToSeed(environment)
    const atTwo = await listExams(plain)
    expect(atTwo.exams).toHaveLength(2)
    expect(callsOf(withoutLoaders)).toBe(10)

    await addExams(3, 'PNL-0002')
    expect((await listExams(plain)).exams).toHaveLength(5)
    expect(callsOf(withoutLoaders)).toBe(19)

    await addExams(5, 'PNL-0001')
    expect((await listExams(plain)).exams).toHaveLength(10)
    expect(callsOf(withoutLoaders)).toBe(34)
  })

  it('answers exactly the same thing with and without the loaders', async () => {
    // O CONTROLE QUE FAZ A COMPARAÇÃO VALER. Se os dois braços respondessem
    // coisas diferentes, o mais barato estaria ganhando por responder menos —
    // a mesma falha que o `sameDataGuard` do benchmark existe para impedir.
    const withLoader = await listExams(loaded)
    const withoutLoader = await listExams(plain)
    expect(withLoader).toEqual(withoutLoader)
    expect(withLoader.exams.length).toBeGreaterThan(1)
  })
})

async function addExams(howMany: number, panelCode: string): Promise<void> {
  for (let index = 0; index < howMany; index += 1) {
    await requestExam(commandDependencies, {
      patientId: 'PAT-0001',
      panelCode,
      requestedOn: '2026-03-01',
    })
  }
}
