// O PROCESSO DO LABORATÓRIO.
//
// O terceiro serviço, e o primeiro a falar mais de dois transportes: REST na
// 4030, GraphQL na 4032 e WebSocket na 4033. Nenhuma das três é publicada ao
// host no perfil padrão do compose — só na sobreposição `dev` —, porque "o
// gateway é a única entrada" (§7.5) precisa ficar verificável com um `curl`
// que não conecta.
//
// A LINHA DE PRONTIDÃO É CONTRATO. `scripts/service-process.ts` espera por ela
// para liberar quem subiu o processo, e um `sleep` no lugar dela é como uma
// suíte vira intermitente. Ela sai DEPOIS de as três portas estarem abertas.
import { localEnvironment } from '@hospital/persistence'
import { startLaboratory } from './service.ts'

async function main(): Promise<void> {
  const started = await startLaboratory(localEnvironment())
  process.stdout.write(
    `laboratory listening: REST ${started.httpPort}, GraphQL ${started.graphqlPort}, ` +
      `WebSocket ${started.notificationPort}\n`,
  )
  // Desligar limpo importa: o pool do Postgres e os sockets abertos ficam
  // pendurados no servidor até o timeout dele se o processo morrer sem
  // fechá-los.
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
