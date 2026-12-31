// O PROCESSO DO MODELO DE LEITURA.
//
// O quinto do compose, na 4050 — fora da faixa dos três serviços de negócio
// (401x, 402x, 403x) e da do mediador (404x), pelo mesmo motivo que o mediador
// saiu da 4030: ele não é um dos serviços da §7.1, e intercalá-lo entre eles
// faria a tabela de portas do plano deixar de ser legível.
//
// A LINHA DE PRONTIDÃO É CONTRATO. `scripts/service-process.ts` espera por ela
// para liberar quem subiu o processo, e um `sleep` no lugar dela é como uma
// suíte vira intermitente.
import { localEnvironment } from '@hospital/persistence'
import { startReadModel } from './service.ts'

async function main(): Promise<void> {
  const started = await startReadModel(localEnvironment())
  process.stdout.write(`readmodel listening: REST ${started.httpPort}\n`)
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void started.stop().then(() => process.exit(0))
    })
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
