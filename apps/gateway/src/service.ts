// A RAIZ DE COMPOSIÇÃO DO GATEWAY.
//
// Tudo é construído aqui e passado à mão: o relógio, a fonte de chaves, a
// trilha de auditoria, os disjuntores, o resolvedor de posse e os quatro
// frontes. Não há contêiner de injeção de dependência — e a decisão foi
// REVISTA nesta fase, porque a Fase 1 nomeou este processo como o gatilho para
// revê-la. Ver `docs/arquitetura/05-visualizacao-logica.md` e o comentário no
// topo de `apps/laboratory/src/websocket-server.ts`.
//
// O QUE A REVISÃO CONCLUIU, em resumo e por extenso lá: o argumento do
// framework (autenticação, RBAC, auditoria, circuit breaker) tem conteúdo
// agora, e mesmo assim a resposta continua sendo não. NestJS declara
// `typescript ^5.x`/`^6.x` nos seus pacotes e este repositório roda TS 7.1.2
// sem passo de build; a regra do projeto, herdada do `api-styles-lab`, é
// "resolver sem o pacote, nunca rebaixar o TypeScript". O custo — roteamento,
// extração de cabeçalho e tratamento de erro escritos à mão — está declarado,
// e a consequência boa é verificável: a exceção "gateway de WebSocket só é
// descoberto se registrado pela classe" continua NÃO SE APLICANDO, porque
// continua não havendo fábrica de provider.
//
// ───────────────────────────────────────────────────────────────────────────
// DUAS PORTAS, E A SEGUNDA É UM DESVIO DECLARADO.
//
//   4000 HTTPS — REST, GraphQL e o `upgrade` do WebSocket
//   4001 gRPC  — o quarto transporte. Ver `grpc-front.ts` para o porquê de não
//                caber na 4000.
import type { Server } from 'node:http'
import { Pool } from 'pg'
import {
  clockFromEnvironment,
  closeServer,
  createJsonServer,
  listen,
  type Clock,
  type Route,
} from '@hospital/messaging'
import {
  endpointFromEnvironment,
  passwordVariableFor,
  type ApplicationRole,
  type Environment,
} from '@hospital/persistence'
import {
  readCertificateAuthority,
  readTlsMaterial,
  PostgresAuditTrail,
  RemoteKeySet,
  verifyAccessToken,
  type AuditTrail,
  type KeySource,
  type TlsMaterial,
  type VerifiedToken,
} from '@hospital/security'
import { AccessControl } from './access-control.ts'
import { BreakerRegistry } from './circuit-breaker.ts'
import { gatewayGraphQLRoute, translateGraphQLFrontError } from './graphql-front.ts'
import { startGrpcFront, type GrpcFront } from './grpc-front.ts'
import { UpstreamOwnershipResolver } from './ownership.ts'
import { gatewayRestRoutes, translateGatewayError } from './rest.ts'
import { upstreamsFrom, type UpstreamConfiguration } from './upstreams.ts'
import { installNotificationFront, type NotificationFront } from './websocket-front.ts'

/** O role do gateway no banco. Ele enxerga `audit` e MAIS NADA — ver a migration 014. */
export const GATEWAY_ROLE: ApplicationRole = 'gateway_app'

function required(environment: Environment, variable: string): string {
  const value = environment[variable]
  if (value === undefined || value.trim().length === 0) {
    throw new Error(
      `${variable} is not set. The gateway reads its issuer, its audience and its ports from ` +
        'the environment only: a default written in a fallback is a default nobody reviews, and ' +
        'these decide who is trusted.',
    )
  }
  return value
}

function port(environment: Environment, variable: string): number {
  const value = Number.parseInt(required(environment, variable), 10)
  if (!Number.isInteger(value) || value < 0 || value > 65_535) {
    throw new Error(`${variable} must be a TCP port and is "${environment[variable] ?? ''}"`)
  }
  return value
}

function positiveInteger(environment: Environment, variable: string): number {
  const value = Number.parseInt(required(environment, variable), 10)
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${variable} must be a positive integer and is "${environment[variable] ?? ''}"`)
  }
  return value
}

export interface GatewayOverrides {
  readonly clock?: Clock
  /** Troca a fonte de chaves sem tocar no caminho de validação. Ver `jwks.ts`. */
  readonly keys?: KeySource
  readonly issuer?: string
  readonly audience?: string
  /** Troca a trilha. É assim que o caminho fail-closed é exercitado. */
  readonly audit?: AuditTrail
}

export interface StartedGateway {
  readonly httpPort: number
  readonly grpcPort: number
  readonly baseUrl: string
  readonly notificationUrl: string
  readonly breakers: BreakerRegistry
  readonly upstreams: UpstreamConfiguration
  readonly tls: TlsMaterial | null
  stop(): Promise<void>
}

export async function startGateway(
  environment: Environment,
  overrides: GatewayOverrides = {},
): Promise<StartedGateway> {
  const clock = overrides.clock ?? clockFromEnvironment(environment['HOSPITAL_CLOCK'])
  const tls = readTlsMaterial(environment, 'gateway')
  const certificateAuthority = readCertificateAuthority(environment)
  const upstreams = upstreamsFrom(environment, certificateAuthority)

  const issuer = overrides.issuer ?? required(environment, 'GATEWAY_TOKEN_ISSUER')
  const audience = overrides.audience ?? required(environment, 'GATEWAY_TOKEN_AUDIENCE')
  const keys: KeySource =
    overrides.keys ?? new RemoteKeySet(required(environment, 'GATEWAY_JWKS_URL'), { clock })

  // A CONEXÃO DE AUDITORIA. `pg.Pool` cru e não Kysely: o gateway escreve UMA
  // instrução, o `INSERT` mora em `@hospital/security`, e um construtor de
  // consulta tipado precisaria de uma interface de banco para uma tabela de
  // que o gateway não é dono.
  const endpoint = endpointFromEnvironment(environment)
  const pool = new Pool({
    host: endpoint.host,
    port: endpoint.port,
    database: endpoint.database,
    user: GATEWAY_ROLE,
    password: required(environment, passwordVariableFor(GATEWAY_ROLE)),
    max: 4,
    ssl: false,
  })
  const audit: AuditTrail =
    overrides.audit ??
    new PostgresAuditTrail({
      query: (text, values) => pool.query(text, [...values]),
    })

  const breakers = new BreakerRegistry(
    clock,
    positiveInteger(environment, 'GATEWAY_BREAKER_FAILURE_THRESHOLD'),
    positiveInteger(environment, 'GATEWAY_BREAKER_OPEN_MILLISECONDS'),
  )
  const ownership = new UpstreamOwnershipResolver(upstreams, breakers)
  const verify = (token: string): Promise<VerifiedToken> =>
    verifyAccessToken(token, { keys, issuer, audience, clock })
  const access = new AccessControl({ verify, audit, ownership })

  const routes: readonly Route[] = [
    ...gatewayRestRoutes({ access, upstreams, breakers }),
    gatewayGraphQLRoute({ access, ownership, upstreams, breakers }),
  ]
  const server: Server = createJsonServer({
    routes,
    translateError: (error) => translateGraphQLFrontError(error) ?? translateGatewayError(error),
    ...(tls === null ? {} : { tls: { key: tls.key, cert: tls.cert } }),
  })
  const notifications: NotificationFront = installNotificationFront(server, { access, upstreams })
  const httpAddress = await listen(server, port(environment, 'GATEWAY_HTTP_PORT'))
  const grpc: GrpcFront = await startGrpcFront(
    port(environment, 'GATEWAY_GRPC_PORT'),
    { access, upstreams, breakers },
    tls === null ? null : { key: tls.key, cert: tls.cert },
  )

  const scheme = tls === null ? 'http' : 'https'
  const socketScheme = tls === null ? 'ws' : 'wss'
  return {
    httpPort: httpAddress.port,
    grpcPort: grpc.port,
    baseUrl: `${scheme}://127.0.0.1:${httpAddress.port}`,
    notificationUrl: `${socketScheme}://127.0.0.1:${httpAddress.port}/notifications`,
    breakers,
    upstreams,
    tls,
    stop: async (): Promise<void> => {
      await notifications.stop()
      await grpc.stop()
      await closeServer(server)
      await pool.end()
    },
  }
}
