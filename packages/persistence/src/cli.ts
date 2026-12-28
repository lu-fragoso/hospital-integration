// `yarn db:migrate` — aplicado contra o Postgres que o `docker compose up` subiu.
//
// Imprime uma linha por migration dizendo COMO QUAL ROLE ela foi aplicada. A
// saída é o artefato que o relatório da fase cola: "as migrations aplicam como
// roles distintos" é uma afirmação que precisa de evidência, e esta é ela.
import { applyMigrations } from './runner.ts'
import { MIGRATIONS_DIRECTORY } from './migrations-directory.ts'
import { localEnvironment } from './environment.ts'

async function main(): Promise<void> {
  // `localEnvironment` lê `env/credentials.env` e `env/host.env` como PISO e
  // deixa o ambiente do processo vencer. É o mesmo ambiente que a suíte usa, de
  // propósito: migrar à mão e testar não podem apontar para bancos diferentes.
  const report = await applyMigrations(MIGRATIONS_DIRECTORY, localEnvironment(), (line) => {
    process.stdout.write(`${line}\n`)
  })
  const fresh = report.applied.filter((entry) => !entry.skipped).length
  process.stdout.write(`${report.applied.length} migrations known, ${fresh} applied in this run.\n`)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`)
  process.exitCode = 1
})
