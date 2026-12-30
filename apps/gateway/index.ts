// A superfície pública do gateway.
//
// Ela existe para os TESTES e para a matriz de conformidade, que sobem o
// processo em memória ou como filho. Nenhum outro serviço importa este pacote:
// a comunicação atravessa HTTP, gRPC e WebSocket, nunca um import — e é a
// regra `services-do-not-import-each-other` do `dependency-cruiser` que mantém
// isso verdadeiro.
export {
  AccessControl,
  bearerFrom,
  Forbidden,
  Unauthenticated,
  type AccessControlDependencies,
  type Principal,
  type ResourceContext,
  type TokenVerifier,
} from './src/access-control.ts'
export {
  BreakerRegistry,
  CircuitBreaker,
  CircuitOpen,
  BREAKER_STATES,
  type BreakerReport,
  type BreakerState,
  type CircuitBreakerOptions,
} from './src/circuit-breaker.ts'
export {
  gatewayGraphQLRoute,
  parseGraphQLRequest,
  translateGraphQLFrontError,
  QueryNotAllowed,
  type GraphQLFrontDependencies,
  type GraphQLRequestBody,
} from './src/graphql-front.ts'
export {
  startGrpcFront,
  AUTHORIZATION_METADATA,
  type GrpcFront,
  type GrpcFrontDependencies,
} from './src/grpc-front.ts'
export {
  parseOwnershipAnswer,
  UpstreamOwnershipResolver,
  type OwnershipAnswer,
  type OwnershipQuestion,
  type OwnershipResolver,
} from './src/ownership.ts'
export {
  gatewayRestRoutes,
  translateGatewayError,
  UpstreamUnreachable,
  type RestFrontDependencies,
} from './src/rest.ts'
export {
  gatewaySurfaces,
  GATEWAY_GRAPHQL_PATH,
  GATEWAY_WEBSOCKET_PATH,
  GRAPHQL_SURFACE,
  GRPC_SURFACES,
  REST_ROUTES,
  WEBSOCKET_SURFACE,
  type GatewaySurface,
  type ResourceLocator,
  type RestRoute,
  type RoutePolicy,
} from './src/routes.ts'
export {
  startGateway,
  GATEWAY_ROLE,
  type GatewayOverrides,
  type StartedGateway,
} from './src/service.ts'
export {
  upstreamsFrom,
  UPSTREAM_NAMES,
  type UpstreamConfiguration,
  type UpstreamEndpoints,
  type UpstreamName,
} from './src/upstreams.ts'
export {
  authorizationHeadersOf,
  installNotificationFront,
  type NotificationFront,
  type WebSocketFrontDependencies,
} from './src/websocket-front.ts'
