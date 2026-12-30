// OS TRÊS PROCESSOS DA SAGA, subidos de verdade.
//
// Prontuário, Farmácia e MEDIADOR, cada um no seu processo, cada um conectando
// ao Postgres como o seu próprio role, falando REST, gRPC e AMQP por socket.
// Não há cliente em processo, não há handler chamado direto e não há servidor
// simulado — e isso não é zelo: dois serviços dentro do mesmo processo
// compartilhariam transação, e o rollback do banco faria o trabalho que a
// compensação deveria fazer. É a quinta armadilha do plano, "a saga que não
// distribui nada", impedida por topologia.
//
// A INJEÇÃO DE FALHA É LIGADA AQUI, por ambiente, nos dois serviços que têm
// limite de transporte. O MEDIADOR não a liga: não há nada para derrubar na
// borda dele — ele chama, não é chamado.
//
// PORTAS PRÓPRIAS, fora das do plano e das do benchmark, para que esta suíte
// rode com o `docker compose up` de pé e com o benchmark rodando ao lado.
//
// O RELÓGIO É FIXO nos três. Nenhuma asserção desta suíte compara instante —
// as asserções são sobre estado final e sobre o conjunto ordenado do log de
// saga —, mas um relógio fixo mantém as LINHAS gravadas iguais em duas
// execuções, o que é o que `benchmark/saga-debuggability/` vai precisar.
import { join } from 'node:path'
import {
  startServiceProcess,
  type ServiceHandle,
  type ServiceSpecification,
} from '../../../scripts/service-process.ts'

export const SAGA_PORTS = {
  ehrHttp: 4940,
  pharmacyHttp: 4950,
  pharmacyGrpc: 4951,
  orchestratorHttp: 4960,
} as const

export const SAGA_CLOCK = 'fixed:2026-03-01T09:00:00.000Z'

/** Topologia própria: um sistema inteiro, isolado do compose e do benchmark. */
export const SAGA_TOPOLOGY_PREFIX = 'saga-suite.'

const SERVICES: readonly ServiceSpecification[] = [
  {
    name: 'pharmacy',
    entry: join('apps', 'pharmacy', 'src', 'main.ts'),
    readyLine: /^pharmacy listening: REST \d+, gRPC \d+$/m,
    port: SAGA_PORTS.pharmacyHttp,
    environment: {
      PHARMACY_HTTP_PORT: String(SAGA_PORTS.pharmacyHttp),
      PHARMACY_GRPC_PORT: String(SAGA_PORTS.pharmacyGrpc),
      HOSPITAL_FAULT_INJECTION: 'on',
    },
  },
  {
    name: 'ehr',
    entry: join('apps', 'ehr', 'src', 'main.ts'),
    readyLine: /^ehr listening: REST \d+$/m,
    port: SAGA_PORTS.ehrHttp,
    environment: {
      EHR_HTTP_PORT: String(SAGA_PORTS.ehrHttp),
      HOSPITAL_FAULT_INJECTION: 'on',
    },
  },
  {
    name: 'orchestrator',
    entry: join('apps', 'orchestrator', 'src', 'main.ts'),
    readyLine: /^orchestrator listening: REST \d+$/m,
    port: SAGA_PORTS.orchestratorHttp,
    environment: {
      ORCHESTRATOR_HTTP_PORT: String(SAGA_PORTS.orchestratorHttp),
      EHR_HTTP_HOST: '127.0.0.1',
      EHR_HTTP_PORT: String(SAGA_PORTS.ehrHttp),
      PHARMACY_GRPC_HOST: '127.0.0.1',
      PHARMACY_GRPC_PORT: String(SAGA_PORTS.pharmacyGrpc),
    },
  },
]

/**
 * A MESMA LISTA, com a injeção DESLIGADA.
 *
 * É o controle negativo exigido pelo plano: "o mesmo cenário com a injeção
 * desligada tem de terminar no estado de sucesso". Uma variável de ambiente é
 * a ÚNICA diferença entre as duas — mesmo binário, mesmas portas, mesmo plano
 * registrado. Se os dois ramos produzirem o mesmo estado final, o teste não
 * está medindo nada.
 */
function withoutInjection(
  specification: ServiceSpecification,
): ServiceSpecification {
  const environment: Record<string, string> = { ...specification.environment }
  delete environment['HOSPITAL_FAULT_INJECTION']
  return { ...specification, environment }
}

export interface StartedSagaServices {
  readonly ehr: ServiceHandle
  readonly pharmacy: ServiceHandle
  readonly orchestrator: ServiceHandle
  readonly faultInjection: boolean
  stopAll(): Promise<void>
}

export async function startSagaServices(
  options: { readonly faultInjection?: boolean } = {},
): Promise<StartedSagaServices> {
  const injecting = options.faultInjection ?? true
  const chosen = injecting ? SERVICES : SERVICES.map(withoutInjection)
  const shared = {
    HOSPITAL_CLOCK: SAGA_CLOCK,
    HOSPITAL_TOPOLOGY_PREFIX: SAGA_TOPOLOGY_PREFIX,
  }
  // A Farmácia e o Prontuário primeiro: o mediador abre o canal gRPC na
  // subida e a saúde dele depende dos dois estarem atendendo.
  const pharmacy = await startServiceProcess(chosen[0] as ServiceSpecification, shared)
  const ehr = await startServiceProcess(chosen[1] as ServiceSpecification, shared)
  const orchestrator = await startServiceProcess(chosen[2] as ServiceSpecification, shared)
  return {
    ehr,
    pharmacy,
    orchestrator,
    faultInjection: injecting,
    stopAll: async (): Promise<void> => {
      await orchestrator.stop()
      await ehr.stop()
      await pharmacy.stop()
    },
  }
}
