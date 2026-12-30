// COMO UM SERVIÇO É SUBIDO COMO PROCESSO FILHO — um lugar só.
//
// Dois consumidores precisam disto: `benchmark/patient-history/`, que mede
// contra servidores de pé, e `packages/saga/testing/`, que sobe os TRÊS
// processos para exercitar as duas variantes da saga. Duas cópias deste código
// seriam duas formas de esperar a subida, e a segunda delas acabaria sendo um
// `sleep` — que é como uma suíte vira intermitente.
//
// A ESPERA É POR SINAL, NUNCA POR TEMPO. O processo filho imprime
// `<serviço> listening: ...` quando terminou de abrir as portas, e é essa
// linha que libera quem esperava. Um `sleep` de dois segundos aqui funcionaria
// na máquina de quem escreveu e falharia no CI frio.
//
// NENHUM DOS DOIS CONSUMIDORES É CÓDIGO DE SERVIÇO. A regra
// `services-do-not-import-the-benchmark` continua valendo; este arquivo mora
// em `scripts/` porque ele é ferramenta de bancada, e porque pô-lo dentro de
// um dos dois consumidores faria o outro importar o primeiro.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { REPOSITORY_ROOT } from '@hospital/persistence'

export interface ServiceHandle {
  readonly name: string
  readonly baseUrl: string
  /** Idempotente: parar um serviço já parado não é erro. */
  stop(): Promise<void>
}

export interface ServiceSpecification {
  readonly name: string
  /** Caminho do ponto de entrada, relativo à raiz do repositório. */
  readonly entry: string
  readonly readyLine: RegExp
  readonly port: number
  readonly environment: Readonly<Record<string, string>>
}

export function startServiceProcess(
  specification: ServiceSpecification,
  shared: Readonly<Record<string, string>>,
): Promise<ServiceHandle> {
  // `stdio: ['ignore','pipe','pipe']` fecha a entrada do filho e abre as duas
  // saídas: a padrão carrega a linha de prontidão, a de erro carrega o motivo
  // quando ele morre antes dela.
  const child = spawn(
    process.execPath,
    [
      '--enable-source-maps',
      // Caminhos ABSOLUTOS. O `-r` do Node resolve um caminho relativo contra
      // a pilha de módulos do pré-carregamento, não contra o `cwd`.
      '-r',
      join(REPOSITORY_ROOT, 'tools', 'swc-register.cjs'),
      join(REPOSITORY_ROOT, specification.entry),
    ],
    {
      cwd: REPOSITORY_ROOT,
      env: { ...process.env, ...shared, ...specification.environment },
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
