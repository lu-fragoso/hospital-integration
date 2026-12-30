// O PROCESSO DO GATEWAY — a única entrada da plataforma.
//
// Duas portas: 4000 HTTPS (REST, GraphQL e o `upgrade` do WebSocket) e 4001
// gRPC. Os quatro serviços de trás não publicam porta ao host no perfil padrão
// do compose, e é isso que torna "o gateway é a única entrada" (§7.5) um
// comando que falha em vez de uma frase — ver o `curl` contra a 4010 no README.
//
// A LINHA DE PRONTIDÃO É CONTRATO, como nos outros quatro processos:
// `scripts/service-process.ts` espera por ela, e um `sleep` no lugar dela é
// como uma suíte vira intermitente. Ela sai DEPOIS de as duas portas estarem
// abertas.
import { localEnvironment } from '@hospital/persistence'
import { startGateway } from './service.ts'

async function main(): Promise<void> {
  const started = await startGateway(localEnvironment())
  process.stdout.write(
    `gateway listening: HTTPS ${started.httpPort}, gRPC ${started.grpcPort}, ` +
      `TLS ${started.tls === null ? 'off' : 'on'}\n`,
  )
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
