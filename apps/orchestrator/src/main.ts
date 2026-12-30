// O PROCESSO DO MEDIADOR.
//
// Ele sobe ao lado dos dois serviços, no compose e na suíte. Não é um "serviço
// de negócio": não tem domínio, não tem recurso e não responde consulta. Ele
// conduz — e é o único processo do repositório que conhece a ordem dos passos.
import { localEnvironment } from '@hospital/persistence'
import { startOrchestrator } from './service.ts'

async function main(): Promise<void> {
  const started = await startOrchestrator(localEnvironment())
  process.stdout.write(`orchestrator listening: REST ${started.httpPort}\n`)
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
