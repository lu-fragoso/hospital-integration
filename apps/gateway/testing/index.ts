// A BANCADA DO GATEWAY, exportada por um SUBCAMINHO e não pelo índice.
//
// Mesma divisão de `@hospital/security/testing` e `@hospital/messaging/in-process`,
// e pelo mesmo motivo: com a bancada no índice, qualquer `import` de
// `@hospital/gateway` ALCANÇARIA o emissor local e o par de chaves de teste
// por um barril — e a regra `nothing-outside-tests-uses-the-test-issuer` do
// `dependency-cruiser` ficaria vermelha sobre código legítimo.
//
// O arquivo é `index.ts` e não `harness.ts` apontado direto porque o
// resolvedor do `dependency-cruiser` casa o subcaminho por diretório; com o
// alvo sendo um arquivo solto, `e2e/cross-transport-conformance.spec.ts`
// aparecia como aresta NÃO RESOLVIDA — e uma aresta não resolvida é uma aresta
// que nenhuma regra consegue proibir.
export {
  gatewaySuiteEnvironment,
  startExtraGateway,
  startPlatform,
  GATEWAY_SUITE_CLOCK,
  GATEWAY_SUITE_PORTS,
  GATEWAY_SUITE_TLS_DIRECTORY,
  GATEWAY_SUITE_TOPOLOGY_PREFIX,
  type PlatformOptions,
  type StartedExtraGateway,
  type StartedPlatform,
} from './harness.ts'
