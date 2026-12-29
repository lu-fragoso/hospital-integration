// O PROCESSO DA FARMÁCIA.
//
// Um processo separado do Prontuário, no compose e no benchmark — é o que
// impede a quinta armadilha do plano, "a saga que não distribui nada": dois
// serviços no mesmo processo compartilham transação, e o rollback do banco
// faria o trabalho que a compensação deveria fazer.
//
// Ele sobe com DUAS portas: 4020 (REST, leitura e operação) e 4021 (gRPC, os
// dois comandos). Nenhuma das duas é publicada ao host no perfil padrão do
// compose — só no perfil `dev` —, porque "o gateway é a única entrada" (§7.5)
// precisa ficar verificável com um `curl` que não conecta.
import { localEnvironment } from '@hospital/persistence'
import { startPharmacy } from './service.ts'

async function main(): Promise<void> {
  const started = await startPharmacy(localEnvironment())
  process.stdout.write(
    `pharmacy listening: REST ${started.httpPort}, gRPC ${started.grpcPort}\n`,
  )
  // Desligar limpo importa: o canal de confirmação do broker e o pool do
  // Postgres ficam abertos, e um container que morre sem fechá-los deixa
  // conexão pendurada no servidor até o timeout dele.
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
