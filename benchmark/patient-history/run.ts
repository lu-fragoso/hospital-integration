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
  // AS DUAS ESTRATEGIAS NA MESMA LINHA, de proposito. A saida do gerador e a
  // primeira coisa que alguem le, e ela nao pode sugerir que o fan-out foi
  // substituido: ele continua medido, em toda execucao.
  const fanOut = results.strategies.fan_out
  const readModel = results.strategies.read_model
  process.stdout.write(
    `patient-history: fan_out ${fanOut.requests} requests / ${fanOut.waves} waves / ` +
      `${fanOut.servicesThatMustBeUp} services up; ` +
      `read_model ${readModel.requests} request / ${readModel.waves} wave / ` +
      `${readModel.servicesThatMustBeUp} service up / ${readModel.readsToAnswer} database ` +
      `read, ${results.staleness.afterTheWriteBeforeDriving.eventsBehind} events behind ` +
      `right after the write; JOIN denied with SQLSTATE ${results.deniedJoin.sqlstate}\n`,
  )
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
