// A BANCADA DO GATEWAY — os quatro serviços de verdade, em TLS, e o gateway
// na frente deles.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE OS SERVIÇOS SÃO PROCESSOS E O GATEWAY NÃO É.
//
// Os quatro sobem como PROCESSOS FILHOS, pelo mesmo motivo da bancada da saga:
// no mesmo processo eles compartilhariam conexão e transação, e "o gateway
// atravessa a rede para alcançá-los" deixaria de ser verdade — a quinta
// armadilha do plano, numa roupa nova.
//
// O gateway sobe EM PROCESSO, e isso é deliberado: é o que permite injetar
// nele a fonte de chaves do emissor local, trocar a trilha de auditoria por
// uma que falha (o caminho fail-closed não tem como ser exercitado de fora) e
// ler o estado dos disjuntores. Nada disso enfraquece o que está sob teste: o
// caminho de rede que importa é o do gateway PARA os serviços, e esse é real,
// com TLS, sobre socket.
//
// ───────────────────────────────────────────────────────────────────────────
// TLS DE VERDADE, GERADO PARA A SUÍTE.
//
// O material é gerado em `.tls-suite/`, separado do `.tls/` que o compose
// monta — a suíte não depende de o compose ter subido, e subir o compose não
// muda o que a suíte testa. Os dois diretórios estão no `.gitignore`, porque
// certificado versionado carrega data de validade dentro e quebra o
// repositório sozinho em algum mês.
//
// Com isso, o caminho exercitado é o inteiro: `createJsonServer` com
// `node:https`, o GraphQL do Apollo sobre HTTPS, o `WebSocketServer` sobre
// `wss`, o servidor gRPC com `ServerCredentials.createSsl`, e do lado do
// gateway os clientes validando contra a CA interna — nunca contra o armazém
// de confiança do sistema, que não conhece esta raiz.
import { join } from 'node:path'
import { REPOSITORY_ROOT, type Environment } from '@hospital/persistence'
import {
  generateTlsMaterial,
  StaticKeySet,
  TLS_DIRECTORY_VARIABLE,
  type AuditTrail,
  type KeySource,
} from '@hospital/security'
import {
  GATEWAY_AUDIENCE,
  LOCAL_ISSUER,
  keySetOf,
  mintToken,
  TEST_KEY_A,
  type Actor,
} from '@hospital/security/testing'
import { CountingClock, type Clock } from '@hospital/messaging'
import {
  startServiceProcess,
  type ServiceHandle,
  type ServiceSpecification,
} from '../../../scripts/service-process.ts'
import { startGateway, type StartedGateway } from '../src/service.ts'

/**
 * PORTAS PRÓPRIAS, na faixa 48xx.
 *
 * Fora das do plano (40xx), das do benchmark e das da suíte de saga (49xx),
 * para que esta suíte rode com o `docker compose up` de pé e com as outras
 * duas ao lado.
 */
export const GATEWAY_SUITE_PORTS = {
  gatewayHttp: 4800,
  gatewayGrpc: 4801,
  ehrHttp: 4810,
  pharmacyHttp: 4820,
  pharmacyGrpc: 4821,
  laboratoryHttp: 4830,
  laboratoryGraphql: 4832,
  laboratoryWs: 4833,
  orchestratorHttp: 4840,
  // O MODELO DE LEITURA, da Fase 4. A bancada da borda sobe os CINCO serviços
  // de trás, porque a matriz de conformidade e a cobertura de política
  // enumeram a superfície INTEIRA — e uma rota cuja origem não sobe seria uma
  // casa da matriz testada contra um 502.
  readModelHttp: 4850,
} as const

export const GATEWAY_SUITE_CLOCK = 'fixed:2026-04-01T09:00:00.000Z'
export const GATEWAY_SUITE_TOPOLOGY_PREFIX = 'gateway-suite.'
export const GATEWAY_SUITE_TLS_DIRECTORY = join(REPOSITORY_ROOT, '.tls-suite')

const SERVICES: readonly ServiceSpecification[] = [
  {
    name: 'pharmacy',
    entry: join('apps', 'pharmacy', 'src', 'main.ts'),
    readyLine: /^pharmacy listening: REST \d+, gRPC \d+$/m,
    port: GATEWAY_SUITE_PORTS.pharmacyHttp,
    environment: {
      PHARMACY_HTTP_PORT: String(GATEWAY_SUITE_PORTS.pharmacyHttp),
      PHARMACY_GRPC_PORT: String(GATEWAY_SUITE_PORTS.pharmacyGrpc),
    },
  },
  {
    name: 'ehr',
    entry: join('apps', 'ehr', 'src', 'main.ts'),
    readyLine: /^ehr listening: REST \d+$/m,
    port: GATEWAY_SUITE_PORTS.ehrHttp,
    environment: { EHR_HTTP_PORT: String(GATEWAY_SUITE_PORTS.ehrHttp) },
  },
  {
    name: 'laboratory',
    entry: join('apps', 'laboratory', 'src', 'main.ts'),
    readyLine: /^laboratory listening: REST \d+, GraphQL \d+, WebSocket \d+$/m,
    port: GATEWAY_SUITE_PORTS.laboratoryHttp,
    environment: {
      LABORATORY_HTTP_PORT: String(GATEWAY_SUITE_PORTS.laboratoryHttp),
      LABORATORY_GRAPHQL_PORT: String(GATEWAY_SUITE_PORTS.laboratoryGraphql),
      LABORATORY_WS_PORT: String(GATEWAY_SUITE_PORTS.laboratoryWs),
    },
  },
  {
    name: 'readmodel',
    entry: join('apps', 'readmodel', 'src', 'main.ts'),
    readyLine: /^readmodel listening: REST \d+$/m,
    port: GATEWAY_SUITE_PORTS.readModelHttp,
    environment: { READMODEL_HTTP_PORT: String(GATEWAY_SUITE_PORTS.readModelHttp) },
  },
  {
    name: 'orchestrator',
    entry: join('apps', 'orchestrator', 'src', 'main.ts'),
    readyLine: /^orchestrator listening: REST \d+$/m,
    port: GATEWAY_SUITE_PORTS.orchestratorHttp,
    environment: {
      ORCHESTRATOR_HTTP_PORT: String(GATEWAY_SUITE_PORTS.orchestratorHttp),
      EHR_HTTP_HOST: '127.0.0.1',
      EHR_HTTP_PORT: String(GATEWAY_SUITE_PORTS.ehrHttp),
      PHARMACY_GRPC_HOST: '127.0.0.1',
      PHARMACY_GRPC_PORT: String(GATEWAY_SUITE_PORTS.pharmacyGrpc),
    },
  },
]

/**
 * O ambiente que o gateway desta bancada recebe.
 *
 * `portOffset` existe para um caso só, e ele é o caminho fail-closed: aquele
 * teste precisa de um SEGUNDO gateway, com a trilha que falha, na frente dos
 * MESMOS quatro serviços. Subir uma segunda plataforma inteira disputaria as
 * portas dos processos filhos e travaria; subir só um segundo gateway, duas
 * portas ao lado, não disputa nada.
 */
export function gatewaySuiteEnvironment(base: Environment, portOffset = 0): Environment {
  return {
    ...base,
    [TLS_DIRECTORY_VARIABLE]: GATEWAY_SUITE_TLS_DIRECTORY,
    GATEWAY_HTTP_PORT: String(GATEWAY_SUITE_PORTS.gatewayHttp + portOffset),
    GATEWAY_GRPC_PORT: String(GATEWAY_SUITE_PORTS.gatewayGrpc + portOffset),
    GATEWAY_EHR_HOST: '127.0.0.1',
    GATEWAY_PHARMACY_HOST: '127.0.0.1',
    GATEWAY_LABORATORY_HOST: '127.0.0.1',
    GATEWAY_ORCHESTRATOR_HOST: '127.0.0.1',
    GATEWAY_READMODEL_HOST: '127.0.0.1',
    EHR_HTTP_PORT: String(GATEWAY_SUITE_PORTS.ehrHttp),
    PHARMACY_HTTP_PORT: String(GATEWAY_SUITE_PORTS.pharmacyHttp),
    PHARMACY_GRPC_PORT: String(GATEWAY_SUITE_PORTS.pharmacyGrpc),
    LABORATORY_HTTP_PORT: String(GATEWAY_SUITE_PORTS.laboratoryHttp),
    LABORATORY_GRAPHQL_PORT: String(GATEWAY_SUITE_PORTS.laboratoryGraphql),
    LABORATORY_WS_PORT: String(GATEWAY_SUITE_PORTS.laboratoryWs),
    ORCHESTRATOR_HTTP_PORT: String(GATEWAY_SUITE_PORTS.orchestratorHttp),
    READMODEL_HTTP_PORT: String(GATEWAY_SUITE_PORTS.readModelHttp),
    GATEWAY_BREAKER_FAILURE_THRESHOLD: '3',
    GATEWAY_BREAKER_OPEN_MILLISECONDS: '5000',
    // Estas três NÃO são lidas quando a bancada injeta o emissor local, e
    // ficam aqui mesmo assim: a raiz de composição as exige, e exigir é o que
    // impede um gateway de subir sem saber em quem confia.
    GATEWAY_TOKEN_ISSUER: LOCAL_ISSUER,
    GATEWAY_TOKEN_AUDIENCE: GATEWAY_AUDIENCE,
    GATEWAY_JWKS_URL: `${LOCAL_ISSUER}/protocol/openid-connect/certs`,
  }
}

export interface StartedPlatform {
  readonly services: readonly ServiceHandle[]
  readonly gateway: StartedGateway
  readonly clock: Clock
  /** Um token do emissor local para um ator da matriz. */
  tokenFor(actor: Actor): string
  stopAll(): Promise<void>
}

export interface PlatformOptions {
  /** Troca a trilha. É assim que o caminho fail-closed é exercitado. */
  readonly audit?: AuditTrail
  /** Troca a fonte de chaves. */
  readonly keys?: KeySource
  readonly gatewayPortOffset?: number
}

export interface StartedExtraGateway {
  readonly gateway: StartedGateway
  tokenFor(actor: Actor): string
  stop(): Promise<void>
}

/**
 * UM SEGUNDO GATEWAY, na frente dos MESMOS serviços já de pé.
 *
 * É o que o teste de fail-closed precisa: a trilha que sempre falha não pode
 * ser a do gateway principal, porque os outros blocos leem linhas de verdade
 * dela. Duas portas ao lado, nada mais muda — e os quatro processos continuam
 * sendo os mesmos.
 */
export async function startExtraGateway(
  environment: Environment,
  options: PlatformOptions & { readonly gatewayPortOffset: number },
): Promise<StartedExtraGateway> {
  const clock = CountingClock.from('2026-04-01T09:00:00.000Z', 1)
  const keys = options.keys ?? new StaticKeySet(keySetOf().keys)
  const gateway = await startGateway(
    gatewaySuiteEnvironment(environment, options.gatewayPortOffset),
    {
      clock,
      keys,
      issuer: LOCAL_ISSUER,
      audience: GATEWAY_AUDIENCE,
      ...(options.audit === undefined ? {} : { audit: options.audit }),
    },
  )
  return {
    gateway,
    tokenFor: (actor) => mintToken(actor, { signWith: TEST_KEY_A, clock }),
    stop: () => gateway.stop(),
  }
}

/**
 * Sobe os quatro serviços e o gateway.
 *
 * A ORDEM IMPORTA e é a mesma da bancada da saga: a Farmácia e o Prontuário
 * antes do mediador, porque ele abre o canal gRPC na subida. O Laboratório não
 * depende de ninguém.
 */
export async function startPlatform(
  environment: Environment,
  options: PlatformOptions = {},
): Promise<StartedPlatform> {
  generateTlsMaterial(GATEWAY_SUITE_TLS_DIRECTORY)
  const shared: Record<string, string> = {
    HOSPITAL_CLOCK: GATEWAY_SUITE_CLOCK,
    HOSPITAL_TOPOLOGY_PREFIX: GATEWAY_SUITE_TOPOLOGY_PREFIX,
    [TLS_DIRECTORY_VARIABLE]: GATEWAY_SUITE_TLS_DIRECTORY,
  }
  const services: ServiceHandle[] = []
  for (const specification of SERVICES) {
    services.push(await startServiceProcess(specification, shared))
  }

  // O RELÓGIO DO GATEWAY É UM CONTADOR, com passo de 1 ms: `exp` e `nbf` são
  // em segundos, e todas as leituras de uma verificação caem no mesmo segundo.
  // Com o passo padrão de 1 s, um token de borda passaria a depender de
  // QUANTAS vezes o código leu o relógio.
  const clock = CountingClock.from('2026-04-01T09:00:00.000Z', 1)
  const keys = options.keys ?? new StaticKeySet(keySetOf().keys)
  const gateway = await startGateway(gatewaySuiteEnvironment(environment), {
    clock,
    keys,
    issuer: LOCAL_ISSUER,
    audience: GATEWAY_AUDIENCE,
    ...(options.audit === undefined ? {} : { audit: options.audit }),
  })

  return {
    services,
    gateway,
    clock,
    tokenFor: (actor) => mintToken(actor, { signWith: TEST_KEY_A, clock }),
    stopAll: async (): Promise<void> => {
      await gateway.stop()
      for (const service of [...services].reverse()) await service.stop()
    },
  }
}

