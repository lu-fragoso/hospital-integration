// OS DOIS SERVIÇOS, SUBIDOS DE VERDADE, como processos filhos.
//
// O benchmark da §7.3 conta requisições e bytes "contra servidores de pé, como
// no benchmark de idas e voltas do irmão". Então aqui não há cliente em
// processo, não há handler chamado direto e não há servidor simulado: dois
// processos separados, cada um conectando ao Postgres como o seu próprio role,
// falando HTTP e gRPC por socket. É também o que permite MEDIR a amplificação
// de falha derrubando um deles — o que não faria sentido algum se os dois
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
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { REPOSITORY_ROOT } from '@hospital/persistence'

export const BENCHMARK_PORTS = {
  ehrHttp: 4910,
  pharmacyHttp: 4920,
  pharmacyGrpc: 4921,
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
 * O PREFIXO DE FILA DO BENCHMARK.
 *
 * Sem ele, a cópia do Prontuário que este arquivo sobe e a que o
 * `docker compose` sobe se ligariam à mesma fila durável e disputariam as
 * mensagens. Metade dos eventos iria para a instância errada, e o artefato
 * deixaria de regenerar idêntico — exatamente do jeito que só aparece quando
 * as duas rodam juntas, que é quando ninguém está olhando.
 *
 * Isto não foi previsto: foi encontrado com o artefato na mão, numa execução
 * em que dois eventos trocaram de ordem porque uma instância esquecida ainda
 * consumia a fila.
 */
export const BENCHMARK_QUEUE_PREFIX = 'benchmark.'

export interface ServiceHandle {
  readonly name: string
  readonly baseUrl: string
  /** Idempotente: parar um serviço já parado não é erro. */
  stop(): Promise<void>
}

interface ServiceSpecification {
  readonly name: string
  readonly entry: string
  readonly readyLine: RegExp
  readonly port: number
  readonly environment: Readonly<Record<string, string>>
}

const SERVICES: readonly ServiceSpecification[] = [
  {
    name: 'ehr',
    entry: join('apps', 'ehr', 'src', 'main.ts'),
    readyLine: /^ehr listening: REST \d+$/m,
    port: BENCHMARK_PORTS.ehrHttp,
    environment: {
      EHR_HTTP_PORT: String(BENCHMARK_PORTS.ehrHttp),
      PHARMACY_GRPC_PORT: String(BENCHMARK_PORTS.pharmacyGrpc),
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
]

function startOne(specification: ServiceSpecification): Promise<ServiceHandle> {
  // `stdio: ['ignore','pipe','pipe']` fecha a entrada do filho e abre as duas
  // saídas: a padrão carrega a linha de prontidão, a de erro carrega o motivo
  // quando ele morre antes dela.
  const child = spawn(
    process.execPath,
    [
      '--enable-source-maps',
      // Caminhos ABSOLUTOS. O `-r` do Node resolve um caminho relativo contra
      // a pilha de módulos do pré-carregamento, não contra o `cwd` — e um
      // `tools/swc-register.cjs` relativo falha com MODULE_NOT_FOUND mesmo com
      // o `cwd` certo.
      '-r',
      join(REPOSITORY_ROOT, 'tools', 'swc-register.cjs'),
      join(REPOSITORY_ROOT, specification.entry),
    ],
    {
      cwd: REPOSITORY_ROOT,
      env: {
        ...process.env,
        ...specification.environment,
        HOSPITAL_CLOCK: BENCHMARK_CLOCK,
        HOSPITAL_QUEUE_PREFIX: BENCHMARK_QUEUE_PREFIX,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  let stopped = false
  const errors: string[] = []
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => errors.push(chunk))

  return new Promise<ServiceHandle>((resolve, reject) => {
    let output = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      output += chunk
      if (!specification.readyLine.test(output)) return
      resolve({
        name: specification.name,
        baseUrl: `http://127.0.0.1:${specification.port}`,
        stop: async (): Promise<void> => {
          if (stopped) return
          stopped = true
          await new Promise<void>((done) => {
            child.once('exit', () => done())
            child.kill('SIGTERM')
          })
        },
      })
    })
    child.once('exit', (code) => {
      if (stopped) return
      reject(
        new Error(
          `${specification.name} exited with code ${String(code)} before it was ready:\n` +
            `${errors.join('')}${output}`,
        ),
      )
    })
  })
}

export interface StartedServices {
  readonly ehr: ServiceHandle
  readonly pharmacy: ServiceHandle
  stopAll(): Promise<void>
}

export async function startServices(): Promise<StartedServices> {
  // A Farmácia primeiro: o Prontuário abre o cliente gRPC na subida, e começar
  // pelo lado que atende evita um primeiro comando contra porta fechada.
  const pharmacy = await startOne(SERVICES[1] as ServiceSpecification)
  const ehr = await startOne(SERVICES[0] as ServiceSpecification)
  return {
    ehr,
    pharmacy,
    stopAll: async (): Promise<void> => {
      await ehr.stop()
      await pharmacy.stop()
    },
  }
}
