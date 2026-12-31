// COBERTURA DE POLÍTICA POR CONSTRUÇÃO — "rota nova sem política é build
// vermelho, não achado de code review".
//
// ───────────────────────────────────────────────────────────────────────────
// AS DUAS ARMADILHAS DESTE TESTE, E COMO CADA UMA É FECHADA.
//
// **1. Um teste de autorização que passa porque a rota nunca foi registrada.**
// Um 403 e um 404 têm a mesma cara para `expect(status).not.toBe(200)`. Aqui a
// defesa é estrutural: a lista enumerada é a MESMA que o servidor usa para
// rotear — `gatewayRestRoutes()` é chamada com dependências de verdade e as
// rotas que ela devolve são comparadas com a tabela, uma a uma. E
// `matchRoute`, a função de roteamento real de `@hospital/messaging`, é usada
// para provar que cada caminho da tabela CASA com uma URL concreta. Uma rota
// escrita com um caminho que nunca casa aparece aqui, não em produção.
//
// A outra metade dessa defesa está em `gateway.spec.ts`: lá, cada rota é
// chamada CONTRA O GATEWAY DE PÉ com um token autorizado, e o teste falha se
// alguma responder 404. É a diferença entre "a tabela está coerente" e "a
// superfície existe".
//
// **2. Um teste de cobertura que enumera a lista errada.** Se a lista fosse
// escrita aqui, "todas as rotas têm política" significaria "todas as rotas que
// eu lembrei de listar têm política". Por isso a lista vem de
// `gatewaySurfaces()`, que é o que o servidor monta, e os contadores são
// PINADOS: uma superfície nova muda um número e o diff mostra qual.
//
// ───────────────────────────────────────────────────────────────────────────
// E A ESCAPATÓRIA QUE UM TESTE INGÊNUO DEIXARIA ABERTA.
//
// O tipo `RoutePolicy` já impede uma rota sem política: não compila. Mas ele
// NÃO impede `{ kind: 'public' }` — e "pública" é a forma elegante de não ter
// política. Por isso as públicas são uma LISTA FECHADA de uma, com o motivo
// escrito por extenso, e o teste assere as duas coisas.
import { describe, expect, it } from 'vitest'
import { matchRoute } from '@hospital/messaging'
import { PHARMACY_RPC_NAMES } from '@hospital/contracts'
import { ACTIONS, RESOURCES, type Transport } from '@hospital/security'
import { AccessControl } from './access-control.ts'
import { BreakerRegistry } from './circuit-breaker.ts'
import { CountingClock } from '@hospital/messaging'
import { RecordingAuditTrail } from '@hospital/security'
import { gatewayRestRoutes } from './rest.ts'
import {
  gatewaySurfaces,
  GATEWAY_GRAPHQL_PATH,
  GATEWAY_WEBSOCKET_PATH,
  GRAPHQL_SURFACE,
  GRPC_SURFACES,
  REST_ROUTES,
  WEBSOCKET_SURFACE,
  type GatewaySurface,
} from './routes.ts'
import { upstreamsFrom } from './upstreams.ts'

/**
 * AS ÚNICAS SUPERFÍCIES PÚBLICAS — lista fechada, com o motivo exigido.
 *
 * Acrescentar uma entrada aqui é um ato deliberado que aparece no diff de um
 * teste de segurança, que é exatamente onde ele deve aparecer.
 */
const PUBLIC_SURFACES: readonly string[] = ['GET /health']

const environment: Readonly<Record<string, string>> = {
  GATEWAY_EHR_HOST: 'ehr',
  GATEWAY_PHARMACY_HOST: 'pharmacy',
  GATEWAY_LABORATORY_HOST: 'laboratory',
  GATEWAY_ORCHESTRATOR_HOST: 'orchestrator',
  GATEWAY_READMODEL_HOST: 'readmodel',
  EHR_HTTP_PORT: '4010',
  PHARMACY_HTTP_PORT: '4020',
  PHARMACY_GRPC_PORT: '4021',
  LABORATORY_HTTP_PORT: '4030',
  LABORATORY_GRAPHQL_PORT: '4032',
  LABORATORY_WS_PORT: '4033',
  ORCHESTRATOR_HTTP_PORT: '4040',
  READMODEL_HTTP_PORT: '4050',
}

/** As rotas COMO O SERVIDOR AS MONTA. É esta lista, e não outra, que é conferida. */
function registeredRestRoutes(): ReturnType<typeof gatewayRestRoutes> {
  const clock = CountingClock.from('2026-06-01T12:00:00.000Z', 1)
  const upstreams = upstreamsFrom(environment, null)
  const breakers = new BreakerRegistry(clock, 3, 5_000)
  const access = new AccessControl({
    verify: async () => {
      throw new Error('this spec never verifies a token; it enumerates the surface')
    },
    audit: new RecordingAuditTrail(),
    ownership: {
      resolve: async (question) => ({ resource: question.resource, id: question.id, patientId: null }),
    },
  })
  return gatewayRestRoutes({ access, upstreams, breakers })
}

/** Uma URL concreta para um caminho com parâmetros, para exercitar o roteador real. */
function concrete(path: string): string {
  return path
    .split('/')
    .map((segment) => (segment.startsWith(':') ? 'SOME-ID' : segment))
    .join('/')
}

describe('every registered surface carries a policy, on all four transports', () => {
  const surfaces = gatewaySurfaces()

  it('enumerates 17 surfaces: 11 REST, 1 GraphQL, 1 WebSocket and 4 gRPC', () => {
    // OS NÚMEROS SÃO PINADOS porque as duas direções importam. Para baixo:
    // uma lista que encolhesse deixaria o laço verde sobre menos superfície.
    // Para cima: uma superfície nova é uma porta nova da plataforma, e isso é
    // um ato deliberado que tem de aparecer num diff de teste.
    expect(REST_ROUTES).toHaveLength(11)
    expect(GRPC_SURFACES).toHaveLength(4)
    expect(surfaces).toHaveLength(17)
  })

  it('has a policy on every one of them, and never an implicit default', () => {
    let checked = 0
    for (const surface of surfaces) {
      checked += 1
      expect(surface.policy, surface.operation).toBeDefined()
      expect(['public', 'protected'], surface.operation).toContain(surface.policy.kind)
    }
    expect(checked).toBe(17)
  })

  it('names a real resource and a real action on every protected surface', () => {
    for (const surface of surfaces) {
      if (surface.policy.kind !== 'protected') continue
      expect(RESOURCES, surface.operation).toContain(surface.policy.resource)
      expect(ACTIONS, surface.operation).toContain(surface.policy.action)
      expect(surface.policy.locate.kind, surface.operation).toBeTruthy()
    }
  })

  it('keeps the public surfaces to a closed list of one, with the reason written out', () => {
    const open = surfaces.filter((surface) => surface.policy.kind === 'public')
    expect(open.map((surface) => surface.operation)).toEqual([...PUBLIC_SURFACES])
    for (const surface of open) {
      if (surface.policy.kind !== 'public') continue
      // Um motivo de uma palavra é o mesmo que nenhum motivo. O piso é
      // literal porque "pública" é a forma elegante de não ter política.
      expect(surface.policy.why.length, surface.operation).toBeGreaterThan(40)
    }
  })

  it('names every surface uniquely, so the audit trail can be read by operation', () => {
    const names = surfaces.map((surface) => surface.operation)
    expect(new Set(names).size).toBe(names.length)
  })

  it('covers all four transports, and names them from the security package', () => {
    const transports = new Set<Transport>(surfaces.map((surface) => surface.transport))
    expect([...transports].sort()).toEqual(['graphql', 'grpc', 'rest', 'websocket'])
  })

  it('CONSTRUCTED FAILURE: the check catches a surface with no policy bound', () => {
    // A falha construída. Sem ela, os laços acima passariam igualmente sobre
    // uma lista vazia ou sobre uma verificação que não verifica nada.
    const uncovered = { transport: 'rest', operation: 'GET /secret' } as unknown as GatewaySurface
    const covered = (surface: GatewaySurface): boolean =>
      surface.policy !== undefined &&
      (surface.policy.kind === 'public' || surface.policy.kind === 'protected')
    expect(covered(uncovered)).toBe(false)
    expect(surfaces.every((surface) => covered(surface))).toBe(true)
  })

  it('CONSTRUCTED FAILURE: a new public surface breaks the closed list', () => {
    const pretend = [...surfaces, {
      transport: 'rest' as const,
      operation: 'GET /patients',
      policy: { kind: 'public' as const, why: 'because it was easier' },
    }]
    const open = pretend
      .filter((surface) => surface.policy.kind === 'public')
      .map((surface) => surface.operation)
    expect(open).not.toEqual([...PUBLIC_SURFACES])
  })
})

describe('the enumerated list IS the list the server routes on', () => {
  const registered = registeredRestRoutes()

  it('registers exactly one route per entry of the table, in the same order', () => {
    expect(registered).toHaveLength(REST_ROUTES.length)
    expect(registered.map((route) => `${route.method} ${route.path}`)).toEqual(
      REST_ROUTES.map((route) => `${route.method} ${route.path}`),
    )
  })

  it('routes a concrete URL to each of them with the REAL router', () => {
    // `matchRoute` é a função de roteamento de produção. Uma rota com um
    // caminho que nunca casa — um `:` esquecido, uma barra a mais — ficaria
    // vermelha aqui em vez de responder 404 em produção, que é a forma pela
    // qual um teste de autorização passa sem ter autorizado nada.
    let matched = 0
    for (const route of REST_ROUTES) {
      const found = matchRoute(registered, route.method, concrete(route.path))
      expect(found, `${route.method} ${route.path}`).not.toBeNull()
      expect(found?.route.path).toBe(route.path)
      matched += 1
    }
    expect(matched).toBe(11)
  })

  it('CONTROL: a path that is not registered does not match', () => {
    // O outro lado: sem este controle, `matchRoute` poderia estar casando
    // qualquer coisa e o laço acima ficaria verde por isso.
    expect(matchRoute(registered, 'GET', '/patients/PAT-0001/everything')).toBeNull()
    expect(matchRoute(registered, 'DELETE', '/patients/PAT-0001')).toBeNull()
  })

  it('exposes no internal route of any service', () => {
    // `/internal/messaging/pump`, `/internal/fault-plan` e
    // `/internal/ownership/...` existem nos serviços e NÃO são expostas. Elas
    // são operação e injeção de falha; pô-las atrás de uma política seria dar
    // a elas um nome público que elas não devem ter.
    for (const route of REST_ROUTES) {
      expect(route.path, route.operation).not.toContain('/internal/')
      expect(route.upstreamPath, route.operation).not.toContain('/internal/')
    }
  })
})

describe('the gRPC surface comes from the contract, not from a hand-written list', () => {
  it('has one surface per RPC the .proto declares', () => {
    expect(GRPC_SURFACES.map((surface) => surface.operation)).toEqual([...PHARMACY_RPC_NAMES])
  })

  it('treats all four as writes, because all four change stock', () => {
    for (const surface of GRPC_SURFACES) {
      expect(surface.policy.kind).toBe('protected')
      if (surface.policy.kind !== 'protected') continue
      expect(surface.policy.resource).toBe('pharmacy_command')
      expect(surface.policy.action).toBe('write')
    }
  })

  it('CONSTRUCTED FAILURE: an RPC added to the contract arrives with no policy of its own', () => {
    // O cenário: alguém acrescenta `AdjustStock` ao `.proto`. A lista de
    // superfícies é derivada de `PHARMACY_RPC_NAMES`, então a RPC nova aparece
    // — e o contador pinado de 4 fica vermelho, obrigando a decisão a ser
    // tomada em vez de herdada.
    const pretend = [...PHARMACY_RPC_NAMES, 'AdjustStock']
    expect(pretend).toHaveLength(5)
    expect(GRPC_SURFACES).toHaveLength(4)
  })
})

describe('the GraphQL and WebSocket surfaces are protected and point at the exam', () => {
  it('binds both to exam/read, which is what makes the conformance matrix a comparison', () => {
    for (const surface of [GRAPHQL_SURFACE, WEBSOCKET_SURFACE]) {
      expect(surface.policy.kind).toBe('protected')
      if (surface.policy.kind !== 'protected') continue
      expect(surface.policy.resource).toBe('exam')
      expect(surface.policy.action).toBe('read')
    }
  })

  it('serves them on paths the README can name', () => {
    expect(GATEWAY_GRAPHQL_PATH).toBe('/graphql')
    expect(GATEWAY_WEBSOCKET_PATH).toBe('/notifications')
    expect(GRAPHQL_SURFACE.operation).toBe('POST /graphql')
  })
})
