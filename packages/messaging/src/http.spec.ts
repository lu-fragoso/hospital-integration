// O servidor HTTP mínimo — roteamento, corpo e tradução de erro.
//
// Metade destes testes é pura (o casamento de rota) e metade sobe um servidor
// DE VERDADE numa porta efêmera e fala com ele por socket. A segunda metade
// existe porque o benchmark da §7.3 conta BYTES DE RESPOSTA, e a conta só vale
// se o `content-length` que o servidor declara for o número de bytes que o
// cliente recebe. Isso não é verificável sem um socket no meio.
import { afterEach, describe, expect, it } from 'vitest'
import type { Server } from 'node:http'
import {
  closeServer,
  createJsonServer,
  listen,
  matchRoute,
  type JsonResponse,
  type Route,
} from './http.ts'

describe('a route matches by segment, and a parameter is a segment', () => {
  const routes: readonly Route[] = [
    { method: 'GET', path: '/health', handler: async () => ({ status: 200, body: {} }) },
    {
      method: 'GET',
      path: '/patients/:id/prescriptions',
      handler: async () => ({ status: 200, body: {} }),
    },
    { method: 'POST', path: '/patients', handler: async () => ({ status: 201, body: {} }) },
  ]

  it('matches a literal path', () => {
    expect(matchRoute(routes, 'GET', '/health')?.route.path).toBe('/health')
  })

  it('captures a parameter and decodes it', () => {
    const matched = matchRoute(routes, 'GET', '/patients/PAT%2D0001/prescriptions')
    expect(matched?.params).toEqual({ id: 'PAT-0001' })
  })

  it('does not match a different method on the same path', () => {
    // Sem isto, um `POST /health` cairia no handler de leitura — a forma mais
    // silenciosa de uma rota fazer outra coisa.
    expect(matchRoute(routes, 'DELETE', '/health')).toBeNull()
  })

  it('does not match a path with the wrong number of segments', () => {
    expect(matchRoute(routes, 'GET', '/patients/PAT-0001')).toBeNull()
    expect(matchRoute(routes, 'GET', '/patients/PAT-0001/prescriptions/extra')).toBeNull()
  })

  it('tolerates a trailing slash, because a client will send one', () => {
    expect(matchRoute(routes, 'GET', '/health/')?.route.path).toBe('/health')
  })
})

describe('the server over a real socket', () => {
  let server: Server | null = null

  afterEach(async () => {
    if (server !== null) {
      await closeServer(server)
      server = null
    }
  })

  async function start(
    routes: readonly Route[],
    translateError?: (error: unknown) => JsonResponse | null,
  ): Promise<string> {
    server = createJsonServer(
      translateError === undefined ? { routes } : { routes, translateError },
    )
    // Porta 0: o sistema escolhe uma livre. Um número fixo aqui faria dois
    // arquivos de teste colidirem no dia em que eles rodassem juntos.
    const address = await listen(server, 0, '127.0.0.1')
    return `http://127.0.0.1:${address.port}`
  }

  it('declares a content-length equal to the bytes it writes', async () => {
    // A asserção que sustenta a contagem de bytes do benchmark da §7.3: duas
    // medições independentes do mesmo número, e elas têm de bater.
    const base = await start([
      {
        method: 'GET',
        path: '/thing',
        handler: async () => ({ status: 200, body: { value: 'acentuação' } }),
      },
    ])
    const response = await fetch(`${base}/thing`)
    const text = await response.text()
    expect(response.headers.get('content-length')).toBe(String(Buffer.byteLength(text, 'utf8')))
    // E o número conta BYTES, não caracteres: a cedilha e o til ocupam dois
    // cada um em UTF-8.
    expect(Buffer.byteLength(text, 'utf8')).toBeGreaterThan(text.length)
  })

  it('reads a JSON body and gives it to the handler', async () => {
    const base = await start([
      {
        method: 'POST',
        path: '/echo',
        handler: async (request) => ({ status: 200, body: { seen: request.body } }),
      },
    ])
    const response = await fetch(`${base}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    })
    expect(await response.json()).toEqual({ seen: { a: 1 } })
  })

  it('answers 404 with a named error for a route that does not exist', async () => {
    const base = await start([])
    const response = await fetch(`${base}/nowhere`)
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: { name: 'NoSuchRoute', message: 'GET /nowhere' },
    })
  })

  it('answers 500 with the error name, and never with a stack', async () => {
    const base = await start([
      {
        method: 'GET',
        path: '/boom',
        handler: () => {
          throw new Error('something went wrong inside')
        },
      },
    ])
    const response = await fetch(`${base}/boom`)
    const body = (await response.json()) as { error: Record<string, unknown> }
    expect(response.status).toBe(500)
    expect(body.error['name']).toBe('Error')
    // A pilha é log, não resposta. Devolvê-la numa API de dado de saúde é
    // entregar caminho de arquivo e estrutura interna a quem perguntou.
    expect(Object.keys(body.error).sort()).toEqual(['message', 'name'])
  })

  it('uses the translation the service gave it, when there is one', async () => {
    class Refused extends Error {
      constructor() {
        super('the domain refused')
        this.name = 'Refused'
      }
    }
    const base = await start(
      [
        {
          method: 'GET',
          path: '/refused',
          handler: () => {
            throw new Refused()
          },
        },
      ],
      (error) =>
        error instanceof Refused
          ? { status: 422, body: { error: { name: error.name, message: error.message } } }
          : null,
    )
    const response = await fetch(`${base}/refused`)
    expect(response.status).toBe(422)
  })

  it('falls back to 500 when the translation declines the error', async () => {
    // O `null` da tradução significa "não é meu"; ele não pode virar 200.
    const base = await start(
      [
        {
          method: 'GET',
          path: '/other',
          handler: () => {
            throw new Error('not translated')
          },
        },
      ],
      () => null,
    )
    expect((await fetch(`${base}/other`)).status).toBe(500)
  })
})
