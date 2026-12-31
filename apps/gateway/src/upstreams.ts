// OS SERVIÇOS DE TRÁS, vistos do gateway.
//
// Quatro processos, cada um no seu endereço, nenhum deles publicando porta ao
// host no perfil padrão do compose. "O gateway é a única entrada" (§7.5) é uma
// propriedade da TOPOLOGIA — do `ports:` que não existe —, e este arquivo é só
// o lado do gateway dela.
//
// NÃO HÁ ENDEREÇO PADRÃO EM CÓDIGO. Mesma regra de `localEnvironment()` e dos
// ports do Laboratório: um host escrito num `??` é um host que ninguém revisa,
// e o modo de falha é o gateway falar com `localhost` dentro de um container
// onde `localhost` é ele mesmo.
import type { Environment } from '@hospital/persistence'

export const UPSTREAM_NAMES = [
  'ehr',
  'pharmacy',
  'laboratory',
  'orchestrator',
  // O QUINTO, da Fase 4. Ele não é um serviço de negócio: é o LADO DE LEITURA,
  // e a única rota que o alcança responde o histórico composto de um paciente.
  // O gateway continua sem enxergar o schema `readmodel` — `gateway_app` não
  // recebeu `USAGE` nele, e a tentação de dar (o gatilho que a Fase 3b
  // declarou, para a posse deixar de custar uma chamada) NÃO foi aceita aqui:
  // ver o ADR-005.
  'readmodel',
] as const
export type UpstreamName = (typeof UPSTREAM_NAMES)[number]

/** As superfícies de um serviço que o gateway alcança. */
export interface UpstreamEndpoints {
  /** REST e GraphQL: URL base completa, com esquema. */
  readonly rest: string
  readonly graphql: string | null
  /** WebSocket: `ws://` ou `wss://`. */
  readonly websocket: string | null
  /** gRPC: `host:porta`, sem esquema — é o que o `@grpc/grpc-js` aceita. */
  readonly grpc: string | null
}

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(
      `${variable} is not set. The gateway has no default address for a service: a host written ` +
        'in a fallback is a host nobody reviews, and inside a container "localhost" is the ' +
        'gateway itself.',
    )
  }
  return value
}

export interface UpstreamConfiguration {
  readonly endpoints: Readonly<Record<UpstreamName, UpstreamEndpoints>>
  /** A CA interna, quando TLS está ligado. `null` é texto claro, declarado. */
  readonly certificateAuthority: string | null
}

export function upstreamsFrom(
  environment: Environment,
  certificateAuthority: string | null,
): UpstreamConfiguration {
  // O ESQUEMA SEGUE O TLS, e a decisão é de uma linha só: com CA, tudo é
  // `https`/`wss`; sem ela, tudo é `http`/`ws`. Dois esquemas convivendo —
  // um serviço em TLS e outro em claro — é a configuração que alguém acha
  // que está criptografada e não está.
  const secure = certificateAuthority !== null
  const http = secure ? 'https' : 'http'
  const ws = secure ? 'wss' : 'ws'
  const host = (variable: string): string => required(environment, variable)
  const port = (variable: string): string => required(environment, variable)
  return {
    certificateAuthority,
    endpoints: {
      ehr: {
        rest: `${http}://${host('GATEWAY_EHR_HOST')}:${port('EHR_HTTP_PORT')}`,
        graphql: null,
        websocket: null,
        grpc: null,
      },
      pharmacy: {
        rest: `${http}://${host('GATEWAY_PHARMACY_HOST')}:${port('PHARMACY_HTTP_PORT')}`,
        graphql: null,
        websocket: null,
        grpc: `${host('GATEWAY_PHARMACY_HOST')}:${port('PHARMACY_GRPC_PORT')}`,
      },
      laboratory: {
        rest: `${http}://${host('GATEWAY_LABORATORY_HOST')}:${port('LABORATORY_HTTP_PORT')}`,
        graphql: `${http}://${host('GATEWAY_LABORATORY_HOST')}:${port('LABORATORY_GRAPHQL_PORT')}`,
        websocket: `${ws}://${host('GATEWAY_LABORATORY_HOST')}:${port('LABORATORY_WS_PORT')}`,
        grpc: null,
      },
      orchestrator: {
        rest: `${http}://${host('GATEWAY_ORCHESTRATOR_HOST')}:${port('ORCHESTRATOR_HTTP_PORT')}`,
        graphql: null,
        websocket: null,
        grpc: null,
      },
      readmodel: {
        rest: `${http}://${host('GATEWAY_READMODEL_HOST')}:${port('READMODEL_HTTP_PORT')}`,
        graphql: null,
        websocket: null,
        grpc: null,
      },
    },
  }
}
