// O PROCESSO DO PRONTUÁRIO.
//
// Separado do da Farmácia, no compose e no benchmark. Dois serviços no mesmo
// processo compartilhariam transação, e o rollback do banco faria o trabalho
// que a compensação da Fase 2 deveria fazer — é a quinta armadilha do plano,
// "a saga que não distribui nada", e ela é impedida por topologia e não por
// cuidado.
import { localEnvironment } from '@hospital/persistence'
import { startEhr } from './service.ts'

async function main(): Promise<void> {
  const started = await startEhr(localEnvironment())
  process.stdout.write(`ehr listening: REST ${started.httpPort}\n`)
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
