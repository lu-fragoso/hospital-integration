// OS TRÊS SERVIÇOS, SUBIDOS DE VERDADE, como processos filhos.
//
// O benchmark da §7.3 conta requisições e bytes "contra servidores de pé, como
// no benchmark de idas e voltas do irmão". Então aqui não há cliente em
// processo, não há handler chamado direto e não há servidor simulado: três
// processos separados, cada um conectando ao Postgres como o seu próprio role,
// falando HTTP por socket. É também o que permite MEDIR a amplificação de
// falha derrubando um por um — o que não faria sentido algum se os três
// vivessem dentro do medidor.
//
// A ESPERA PELA SUBIDA É POR SINAL, NÃO POR TEMPO. O processo filho imprime
// `<serviço> listening: ...` quando terminou de abrir as portas, e é essa
// linha que libera o medidor. Um `sleep` de 2 s aqui funcionaria na máquina de
// quem escreveu e falharia no CI frio, que é como uma suíte vira
// intermitente — e este repositório não tem teste intermitente.
//
// PORTAS PRÓPRIAS, fora das do plano. O benchmark sobe a sua própria cópia dos
// serviços, e se ele usasse 4010/4020/4021 não poderia rodar enquanto o
// `docker compose up` estivesse de pé — que é exatamente quando alguém vai
// querer rodá-lo.
import { join } from 'node:path'
import {
  startServiceProcess,
  type ServiceHandle,
  type ServiceSpecification,
} from '../../scripts/service-process.ts'

export const BENCHMARK_PORTS = {
  ehrHttp: 4910,
  pharmacyHttp: 4920,
  pharmacyGrpc: 4921,
  // O Laboratório sobe as TRÊS portas dele aqui, mesmo que o fan-out só use a
  // REST: subir meio serviço no banco de medição seria medir contra um
  // processo que não é o que o compose sobe.
  laboratoryHttp: 4930,
  laboratoryGraphql: 4932,
  laboratoryWs: 4933,
  // O MODELO DE LEITURA, da Fase 4. Mesma faixa própria do benchmark, para
  // poder rodar enquanto o `docker compose up` (4050) estiver de pé.
  readModelHttp: 4950,
} as const

/**
 * O relógio dos processos do benchmark.
 *
 * Nenhuma resposta medida aqui carrega instante — as consultas de leitura
 * devolvem identificadores, estados e dias de calendário, e é por isso que os
 * bytes já seriam estáveis sem isto. O relógio é fixado mesmo assim para que
 * as LINHAS GRAVADAS no banco durante a medição também sejam as mesmas em duas
 * execuções: no dia em que um campo de instante aparecer numa resposta, o
 * artefato continua regenerando idêntico em vez de começar a oscilar.
 */
export const BENCHMARK_CLOCK = 'fixed:2026-03-01T09:00:00.000Z'

/**
 * O PREFIXO DE TOPOLOGIA DO BENCHMARK — ele nomeia o exchange E a fila.
 *
 * Sem ele, a cópia dos serviços que este arquivo sobe e a que o
 * `docker compose` sobe viveriam na mesma topologia: disputariam as mesmas
 * mensagens, e tudo o que esta publicasse chegaria à fila daquela. As duas
 * metades do problema foram encontradas rodando, não previstas — a primeira
 * com o artefato trocando a ordem de dois eventos, a segunda com o
 * `docker compose up` drenando um acúmulo de mensagens de teste.
 */
export const BENCHMARK_TOPOLOGY_PREFIX = 'benchmark.'

const SERVICES: readonly ServiceSpecification[] = [
  {
    name: 'ehr',
    entry: join('apps', 'ehr', 'src', 'main.ts'),
    readyLine: /^ehr listening: REST \d+$/m,
    port: BENCHMARK_PORTS.ehrHttp,
    environment: { EHR_HTTP_PORT: String(BENCHMARK_PORTS.ehrHttp) },
  },
  {
    name: 'laboratory',
    entry: join('apps', 'laboratory', 'src', 'main.ts'),
    readyLine: /^laboratory listening: REST \d+, GraphQL \d+, WebSocket \d+$/m,
    port: BENCHMARK_PORTS.laboratoryHttp,
    environment: {
      LABORATORY_HTTP_PORT: String(BENCHMARK_PORTS.laboratoryHttp),
      LABORATORY_GRAPHQL_PORT: String(BENCHMARK_PORTS.laboratoryGraphql),
      LABORATORY_WS_PORT: String(BENCHMARK_PORTS.laboratoryWs),
    },
  },
  {
    name: 'pharmacy',
    entry: join('apps', 'pharmacy', 'src', 'main.ts'),
    readyLine: /^pharmacy listening: REST \d+, gRPC \d+$/m,
    port: BENCHMARK_PORTS.pharmacyHttp,
    environment: {
      PHARMACY_HTTP_PORT: String(BENCHMARK_PORTS.pharmacyHttp),
      PHARMACY_GRPC_PORT: String(BENCHMARK_PORTS.pharmacyGrpc),
    },
  },
  {
    name: 'readmodel',
    entry: join('apps', 'readmodel', 'src', 'main.ts'),
    readyLine: /^readmodel listening: REST \d+$/m,
    port: BENCHMARK_PORTS.readModelHttp,
    environment: { READMODEL_HTTP_PORT: String(BENCHMARK_PORTS.readModelHttp) },
  },
]

function start(specification: ServiceSpecification): Promise<ServiceHandle> {
  return startServiceProcess(specification, {
    HOSPITAL_CLOCK: BENCHMARK_CLOCK,
    HOSPITAL_TOPOLOGY_PREFIX: BENCHMARK_TOPOLOGY_PREFIX,
  })
}

export interface StartedServices {
  readonly ehr: ServiceHandle
  readonly laboratory: ServiceHandle
  readonly pharmacy: ServiceHandle
  /**
   * O MODELO DE LEITURA, da Fase 4. Ele é subido junto com os três e NÃO
   * depende de nenhum deles — nem na subida, nem depois. É essa independência
   * que a fase C do medidor transforma em número: com os três mortos, este
   * processo continua respondendo.
   */
  readonly readmodel: ServiceHandle
  stopAll(): Promise<void>
}

export async function startServices(): Promise<StartedServices> {
  // A ordem deixou de importar na Fase 2 — o Prontuário não abre mais cliente
  // gRPC nenhum na subida, porque ele não conhece a Farmácia —, mas continua
  // sendo esta por um motivo que não mudou: o lado que atende sobe primeiro.
  // O Laboratório não conhece nem é conhecido por ninguém na subida.
  const pharmacy = await start(SERVICES[2] as ServiceSpecification)
  const laboratory = await start(SERVICES[1] as ServiceSpecification)
  const ehr = await start(SERVICES[0] as ServiceSpecification)
  // O modelo de leitura sobe por último e sem depender de ninguém: a ordem
  // aqui é indiferente, e o fato de ser indiferente é o ponto.
  const readmodel = await start(SERVICES[3] as ServiceSpecification)
  return {
    ehr,
    laboratory,
    pharmacy,
    readmodel,
    stopAll: async (): Promise<void> => {
      await ehr.stop()
      await laboratory.stop()
      await pharmacy.stop()
      await readmodel.stop()
    },
  }
}
