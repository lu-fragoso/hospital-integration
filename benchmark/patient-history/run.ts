// `yarn benchmark:patient-history` — regenera `results.json`.
//
// O arquivo é gravado com indentação de dois espaços e `\n` no fim, e a ordem
// das chaves é a ordem em que `measure.ts` as monta. As duas coisas importam:
// o CI roda este gerador e depois `git diff --exit-code`, e qualquer
// instabilidade de formatação apareceria como uma mudança que ninguém fez.
//
// `.gitattributes` fixa LF para este arquivo; sem isso, regenerá-lo numa
// máquina Windows mudaria todas as linhas.
import { writeFileSync } from 'node:fs'
import { localEnvironment } from '@hospital/persistence'
import { measurePatientHistory, RESULTS_PATH } from './measure.ts'

async function main(): Promise<void> {
  const results = await measurePatientHistory(localEnvironment())
  writeFileSync(RESULTS_PATH, `${JSON.stringify(results, null, 2)}\n`, 'utf8')
  process.stdout.write(
    `patient-history: ${results.strategies.fan_out.requests} requests, ` +
      `${results.strategies.fan_out.responseBytes.total} response bytes, ` +
      `${results.strategies.fan_out.servicesThatMustBeUp} services that must be up, ` +
      `JOIN denied with SQLSTATE ${results.deniedJoin.sqlstate}\n`,
  )
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
