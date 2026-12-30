// O FRONTE gRPC DO GATEWAY — o quarto transporte, e o único sobre OUTRO
// recurso.
//
// Os três primeiros (REST, GraphQL, WebSocket) estão sobre `exam`. Este está
// sobre `pharmacy_command`: reservar, confirmar, liberar e cancelar. A matriz
// de conformidade roda, por recurso, contra os transportes que AQUELE recurso
// expõe — e o que ela compara aqui é que a decisão para o mesmo papel é a
// mesma função, não que o recurso seja o mesmo.
//
// ───────────────────────────────────────────────────────────────────────────
// POR QUE UMA PORTA PRÓPRIA (4001), E ISSO É UM DESVIO DA TABELA DO PLANO.
//
// A tabela de portas do plano dá ao gateway a 4000 e só. gRPC é HTTP/2 com
// enquadramento próprio; o `@grpc/grpc-js` traz o seu próprio servidor e não
// há como multiplexá-lo com o `node:https` que atende REST e GraphQL na mesma
// porta. As opções eram não expor gRPC pelo gateway — e aí "o gateway é a
// única entrada" seria falso para um dos quatro transportes — ou abrir uma
// segunda porta na faixa do gateway. A segunda é a que mantém a afirmação
// verdadeira, e o desvio está declarado em `env/host.env`, no README e no
// passo 6, como o mediador da Fase 2 declarou o dele.
//
// ───────────────────────────────────────────────────────────────────────────
// ELE É UM PROCURADOR GENÉRICO, E ISSO É DELIBERADO.
//
// O gateway não conhece o conteúdo de `ReserveStock`: ele recebe a mensagem já
// desserializada pela MESMA `PackageDefinition` que o servidor da Farmácia usa
// (`@hospital/contracts`), autoriza, e repassa o objeto intacto. Um procurador
// que lesse campos passaria a ter opinião sobre o contrato, e duas opiniões
// sobre um contrato é a quarta falha deste projeto outra vez.
//
// AS QUATRO RPCS SAEM DE `PHARMACY_RPC_NAMES`. Uma RPC nova no `.proto`
// aparece sem política e o teste de cobertura fica vermelho.
import * as grpc from '@grpc/grpc-js'
import {
  loadPharmacyPackageDefinition,
  PHARMACY_RPC_NAMES,
  PHARMACY_SERVICE_NAME,
  type PharmacyRpcName,
} from '@hospital/contracts'
import { AuditWriteFailed } from '@hospital/security'
import { Forbidden, Unauthenticated, type AccessControl } from './access-control.ts'
import { CircuitOpen, type BreakerRegistry } from './circuit-breaker.ts'
import { GRPC_SURFACES } from './routes.ts'
import type { UpstreamConfiguration } from './upstreams.ts'

/** O cabeçalho que carrega o token em gRPC. Minúsculo, como toda chave de metadados. */
export const AUTHORIZATION_METADATA = 'authorization'

function pharmacyServiceDefinition(): grpc.ServiceDefinition {
  const definition = loadPharmacyPackageDefinition()
  const service = definition[PHARMACY_SERVICE_NAME]
  if (service === undefined) {
    throw new Error(`${PHARMACY_SERVICE_NAME} is not in pharmacy.proto`)
  }
  return service as grpc.ServiceDefinition
}

type RawCall = grpc.ServerUnaryCall<Record<string, unknown>, Record<string, unknown>>
type RawCallback = grpc.sendUnaryData<Record<string, unknown>>

interface ForwardingClient extends grpc.Client {
  [method: string]: unknown
}

function fail(code: grpc.status, message: string): grpc.ServiceError {
  const error = new Error(message) as grpc.ServiceError
  error.code = code
  error.details = message
  error.metadata = new grpc.Metadata()
  return error
}

/** O que uma chamada repassada devolve: a recusa do serviço OU a resposta dele. */
interface ForwardedOutcome {
  readonly error: grpc.ServiceError | null
  readonly response: Record<string, unknown>
}

/**
 * O QUE CONTA COMO FALHA PARA O CIRCUIT BREAKER, do lado gRPC.
 *
 * A mesma regra do REST, traduzida: `UNAVAILABLE`, `DEADLINE_EXCEEDED`,
 * `INTERNAL` e `UNKNOWN` são a Farmácia não respondendo.
 * `FAILED_PRECONDITION` e `NOT_FOUND` são a Farmácia RESPONDENDO — ela está de
 * pé e disse não. Um breaker que contasse estoque insuficiente como falha
 * abriria o circuito no cenário S2 da saga, que é o caminho de compensação
 * mais exercitado deste repositório.
 */
const TRANSPORT_FAILURE_CODES: readonly grpc.status[] = [
  grpc.status.UNAVAILABLE,
  grpc.status.DEADLINE_EXCEEDED,
  grpc.status.INTERNAL,
  grpc.status.UNKNOWN,
]

function isTransportFailure(outcome: ForwardedOutcome): boolean {
  return outcome.error !== null && TRANSPORT_FAILURE_CODES.includes(outcome.error.code)
}

export interface GrpcFrontDependencies {
  readonly access: AccessControl
  readonly upstreams: UpstreamConfiguration
  readonly breakers: BreakerRegistry
}

export interface GrpcFront {
  readonly server: grpc.Server
  readonly port: number
  stop(): Promise<void>
}

/**
 * O cliente para a Farmácia, montado uma vez.
 *
 * TLS QUANDO HÁ CA, texto claro quando não há — a mesma regra de uma linha que
 * `upstreamsFrom` aplica ao REST. `createSsl(ca)` com a CA interna é o que faz
 * o gateway recusar um certificado assinado por outra raiz.
 */
function createForwardingClient(upstreams: UpstreamConfiguration): ForwardingClient {
  const address = upstreams.endpoints.pharmacy.grpc
  if (address === null) throw new Error('the pharmacy has no gRPC address configured')
  const Constructor = grpc.makeClientConstructor(
    pharmacyServiceDefinition(),
    'PharmacyCommandService',
  )
  const credentials =
    upstreams.certificateAuthority === null
      ? grpc.credentials.createInsecure()
      : grpc.credentials.createSsl(Buffer.from(upstreams.certificateAuthority, 'utf8'))
  return new Constructor(address, credentials) as ForwardingClient
}

export async function startGrpcFront(
  port: number,
  dependencies: GrpcFrontDependencies,
  tls: { readonly key: string; readonly cert: string } | null,
): Promise<GrpcFront> {
  const client = createForwardingClient(dependencies.upstreams)
  const server = new grpc.Server()
  const handlers: Record<string, grpc.UntypedHandleCall> = {}

  for (const rpc of PHARMACY_RPC_NAMES) {
    handlers[rpc] = ((call: RawCall, callback: RawCallback): void => {
      void handle(rpc, call, callback, client, dependencies)
    }) as grpc.UntypedHandleCall
  }
  server.addService(pharmacyServiceDefinition(), handlers)

  const credentials =
    tls === null
      ? grpc.ServerCredentials.createInsecure()
      : grpc.ServerCredentials.createSsl(null, [
          { private_key: Buffer.from(tls.key, 'utf8'), cert_chain: Buffer.from(tls.cert, 'utf8') },
        ])

  const bound = await new Promise<number>((resolve, reject) => {
    server.bindAsync(`0.0.0.0:${port}`, credentials, (error, actual) =>
      error === null ? resolve(actual) : reject(error),
    )
  })

  return {
    server,
    port: bound,
    stop: async (): Promise<void> => {
      client.close()
      await new Promise<void>((resolve) => server.tryShutdown(() => resolve()))
    },
  }
}

async function handle(
  rpc: PharmacyRpcName,
  call: RawCall,
  callback: RawCallback,
  client: ForwardingClient,
  dependencies: GrpcFrontDependencies,
): Promise<void> {
  const surface = GRPC_SURFACES.find((entry) => entry.operation === rpc)
  if (surface === undefined) {
    // Inalcançável enquanto a lista vier do contrato — e é por isso que ela
    // vem. Se alguém a escrevesse à mão, este seria o caminho de uma RPC sem
    // política, e ele FECHA em vez de deixar passar.
    callback(fail(grpc.status.PERMISSION_DENIED, `${rpc} has no policy bound to it`))
    return
  }
  const header = call.metadata.get(AUTHORIZATION_METADATA)[0]
  const headers = { authorization: typeof header === 'string' ? header : undefined }

  try {
    const principal = await dependencies.access.authenticate(headers)
    await dependencies.access.authorize(principal, surface.policy, 'grpc', {
      resourceId: rpc,
    })
  } catch (error) {
    if (error instanceof Unauthenticated) {
      callback(fail(grpc.status.UNAUTHENTICATED, error.reason))
      return
    }
    if (error instanceof Forbidden) {
      callback(fail(grpc.status.PERMISSION_DENIED, 'forbidden'))
      return
    }
    if (error instanceof AuditWriteFailed) {
      // `UNAVAILABLE` e não `INTERNAL`: é o mesmo significado do 503 do REST —
      // o gateway está de pé e recusou-se a servir, e vale tentar de novo.
      callback(fail(grpc.status.UNAVAILABLE, 'the access could not be audited, so it was refused'))
      return
    }
    callback(fail(grpc.status.INTERNAL, error instanceof Error ? error.message : String(error)))
    return
  }

  const method = client[rpc]
  if (typeof method !== 'function') {
    callback(fail(grpc.status.INTERNAL, `${rpc} is not on the pharmacy client`))
    return
  }
  const breaker = dependencies.breakers.of('pharmacy')
  try {
    const outcome = await breaker.run(
      () =>
        new Promise<ForwardedOutcome>((resolve) => {
          ;(
            method as (
              request: unknown,
              done: (error: grpc.ServiceError | null, value?: Record<string, unknown>) => void,
            ) => void
          ).call(client, call.request, (error, value) => {
            resolve({ error, response: value ?? {} })
          })
        }),
      isTransportFailure,
    )
    if (outcome.error !== null) {
      // A RECUSA DE REGRA DA FARMÁCIA ATRAVESSA COM O CÓDIGO DELA. Traduzir um
      // `FAILED_PRECONDITION` em `INTERNAL` faria o mediador deixar de
      // distinguir "estoque insuficiente" de "a rede caiu" — que é
      // precisamente a distinção de que a saga depende.
      callback(fail(outcome.error.code ?? grpc.status.UNKNOWN, outcome.error.details))
      return
    }
    callback(null, outcome.response)
  } catch (error) {
    if (error instanceof CircuitOpen) {
      callback(fail(grpc.status.UNAVAILABLE, error.message))
      return
    }
    callback(fail(grpc.status.INTERNAL, error instanceof Error ? error.message : String(error)))
  }
}
