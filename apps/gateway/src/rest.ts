// O FRONTE REST DO GATEWAY — e ele é um REPASSE, não um serviço.
//
// Nenhuma rota daqui tem regra de negócio: o gateway autentica, autoriza,
// audita e repassa. A §7 é explícita sobre isso na tabela D1 — "`gateway`:
// sem domínio". Um gateway que validasse corpo ou interpretasse resposta
// passaria a ter uma segunda opinião sobre o contrato do serviço, e duas
// opiniões sobre um contrato é a quarta falha deste projeto outra vez.
//
// O CORPO DO SERVIÇO É REPASSADO COMO VEIO, com o status que veio. Um gateway
// que traduzisse `409` para `400` faria o cliente ler um erro que o serviço
// não cometeu.
import { jsonCall, type JsonResponse, type Route } from '@hospital/messaging'
import { AuditWriteFailed } from '@hospital/security'
import { Forbidden, Unauthenticated, type AccessControl } from './access-control.ts'
import { CircuitOpen, type BreakerRegistry } from './circuit-breaker.ts'
import { REST_ROUTES, type RestRoute } from './routes.ts'
import type { UpstreamConfiguration } from './upstreams.ts'

export class UpstreamUnreachable extends Error {
  constructor(
    readonly service: string,
    cause: unknown,
  ) {
    super(
      `the ${service} service did not answer: ${cause instanceof Error ? cause.message : String(cause)}`,
    )
    this.name = 'UpstreamUnreachable'
  }
}

/**
 * A tradução de erro da borda, e os quatro códigos são deliberados:
 *
 *   401 — não autenticado. Sem sujeito, e por isso sem linha de auditoria.
 *   403 — autenticado e recusado. COM linha de auditoria, já escrita.
 *   503 — a trilha de auditoria falhou, ou o circuito está aberto. É o código
 *         de "não agora": o gateway está de pé e recusou-se a servir.
 *   502 — o serviço de baixo não respondeu. É falha DELE, e o cliente precisa
 *         distinguir isso de uma recusa.
 *
 * O CORPO DE UM 403 NÃO DIZ POR QUÊ, e isso é deliberado: a frase de
 * diagnóstico vai para a trilha e para o log, não para quem foi recusado.
 * "Você não cuida deste paciente" é informação sobre o sistema entregue a quem
 * não passou pela política.
 */
export function translateGatewayError(error: unknown): JsonResponse | null {
  if (error instanceof Unauthenticated) {
    return {
      status: 401,
      body: { error: { name: error.name, reason: error.reason, message: error.message } },
    }
  }
  if (error instanceof Forbidden) {
    return {
      status: 403,
      body: { error: { name: 'Forbidden', policy: error.decision.policy, message: 'forbidden' } },
    }
  }
  if (error instanceof AuditWriteFailed) {
    return {
      status: 503,
      body: {
        error: {
          name: error.name,
          message:
            'the access could not be audited, so it was refused. This platform is fail-closed ' +
            'on the audit trail by decision.',
        },
      },
    }
  }
  if (error instanceof CircuitOpen) {
    return {
      status: 503,
      body: { error: { name: 'CircuitOpen', service: error.service, message: error.message } },
    }
  }
  if (error instanceof UpstreamUnreachable) {
    return { status: 502, body: { error: { name: error.name, message: error.message } } }
  }
  return null
}

function fill(path: string, params: Readonly<Record<string, string>>): string {
  return path
    .split('/')
    .map((segment) =>
      segment.startsWith(':') ? encodeURIComponent(params[segment.slice(1)] ?? '') : segment,
    )
    .join('/')
}

export interface RestFrontDependencies {
  readonly access: AccessControl
  readonly upstreams: UpstreamConfiguration
  readonly breakers: BreakerRegistry
}

export function gatewayRestRoutes(dependencies: RestFrontDependencies): readonly Route[] {
  return REST_ROUTES.map((route: RestRoute): Route => ({
    method: route.method,
    path: route.path,
    handler: async (request) => {
      if (route.policy.kind === 'public') {
        // A ÚNICA superfície sem sujeito. Ela não repassa nada: responder a
        // saúde do gateway chamando um serviço faria a saúde DELE depender da
        // saúde de outro, e o orquestrador de container reiniciaria o gateway
        // por causa do Prontuário.
        return { status: 200, body: { service: 'gateway', status: 'up' } }
      }
      const principal = await dependencies.access.authenticate(request.headers)
      await dependencies.access.authorize(principal, route.policy, 'rest', {
        params: request.params,
        body: request.body,
      })

      const endpoint = dependencies.upstreams.endpoints[route.upstream]
      const query = request.query.toString()
      const url =
        `${endpoint.rest}${fill(route.upstreamPath, request.params)}` +
        (query.length === 0 ? '' : `?${query}`)
      const breaker = dependencies.breakers.of(route.upstream)
      try {
        const outcome = await breaker.run(
          () =>
            jsonCall(url, {
              method: route.method,
              ...(request.body === undefined
                ? {}
                : { body: JSON.stringify(request.body) }),
              ...(dependencies.upstreams.certificateAuthority === null
                ? {}
                : { ca: dependencies.upstreams.certificateAuthority }),
            }),
          (result) => result.status >= 500,
        )
        return { status: outcome.status, body: outcome.body }
      } catch (error) {
        if (error instanceof CircuitOpen) throw error
        throw new UpstreamUnreachable(route.upstream, error)
      }
    },
  }))
}
