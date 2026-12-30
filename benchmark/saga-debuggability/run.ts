// `yarn benchmark:saga-debuggability` — regenera `results.json`.
//
// O arquivo é gravado com indentação de dois espaços e `\n` no fim, e a ordem
// das chaves é a ordem em que `measure.ts` as monta. As duas coisas importam:
// o CI roda este gerador e depois `git diff --exit-code`, e qualquer
// instabilidade de formatação apareceria como uma mudança que ninguém fez.
//
// `.gitattributes` fixa LF para este arquivo e para os dois patches de
// `fifth-step/`; sem isso, regenerá-los numa máquina Windows mudaria todas as
// linhas — e `git apply` recusaria os patches.
import { writeFileSync } from 'node:fs'
import { localEnvironment } from '@hospital/persistence'
import { measureSagaDebuggability, RESULTS_PATH } from './measure.ts'

async function main(): Promise<void> {
  const results = await measureSagaDebuggability(localEnvironment())
  writeFileSync(RESULTS_PATH, `${JSON.stringify(results, null, 2)}\n`, 'utf8')
  const orchestration = results.variants.orchestration
  const choreography = results.variants.choreography
  process.stdout.write(
    `saga-debuggability: stepsToTrace ${orchestration.stepsToTrace} vs ` +
      `${choreography.stepsToTrace}, servicesToInspect ${orchestration.servicesToInspect} vs ` +
      `${choreography.servicesToInspect}, edges ${orchestration.edges.whoKnowsWhom} vs ` +
      `${choreography.edges.whoKnowsWhom}, servicesChangedToAddStep ` +
      `${orchestration.servicesChangedToAddStep} vs ${choreography.servicesChangedToAddStep}, ` +
      `correlationLookups ${orchestration.correlationLookups} vs ` +
      `${choreography.correlationLookups}\n`,
  )
}

main().catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exitCode = 1
})
