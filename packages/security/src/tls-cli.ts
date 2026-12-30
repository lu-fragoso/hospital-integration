// O PONTO DE ENTRADA DO SERVIÇO `tls` DO COMPOSE.
//
// Ele roda UMA VEZ, escreve a CA e os cinco certificados num volume
// compartilhado e TERMINA. Os outros containers o esperam com
// `depends_on: { tls: { condition: service_completed_successfully } }` — que é
// o mecanismo do Compose para "faça isto antes, e só depois suba o resto".
//
// POR QUE UM PROCESSO DEDICADO e não cada serviço gerando o seu: porque todos
// precisam confiar na MESMA CA. Cinco processos gerando cada um a sua raiz
// produziria cinco raízes e nenhuma conversa. E porque gerar na subida de cada
// serviço faria a ordem do `docker compose up` decidir qual CA vale.
//
// IDEMPOTENTE POR PADRÃO: se o volume já tem o material completo, ele não
// regenera. `--force` existe para quando se quer trocar a raiz.
import { generateTlsMaterial } from './certificates.ts'
import { TLS_DIRECTORY_VARIABLE } from './tls.ts'

function main(): void {
  const directory = process.env[TLS_DIRECTORY_VARIABLE]
  if (directory === undefined || directory.trim().length === 0) {
    throw new Error(
      `${TLS_DIRECTORY_VARIABLE} is not set. There is no default path here: a directory written ` +
        'in a fallback is a directory nobody reviews, and this one holds private keys.',
    )
  }
  const report = generateTlsMaterial(directory, process.argv.includes('--force'))
  process.stdout.write(
    report.regenerated
      ? `tls: generated an internal CA and ${report.subjects.length} certificates in ${report.directory}\n`
      : `tls: ${report.directory} already holds a complete set; nothing regenerated\n`,
  )
}

try {
  main()
} catch (error) {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exitCode = 1
}
