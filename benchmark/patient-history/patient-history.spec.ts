// O ARTEFATO DA §7.3, conferido contra o que o código produz AGORA.
//
// Este arquivo MEDE DE NOVO — sobe os dois serviços, reinicia o banco, roda as
// três fases — e compara o resultado com o `results.json` versionado. É a
// diferença entre "o arquivo existe" e "o arquivo é o que o repositório
// produz hoje".
//
// O CI faz a mesma coisa por outro caminho (`yarn benchmark:patient-history`
// seguido de `git diff --exit-code`). Os dois existem de propósito: o do CI
// pega a regeneração byte a byte, inclusive formatação; este pega a mesma
// coisa dentro da suíte, onde a falha aparece com o campo que divergiu em vez
// de com um diff de JSON.
import { readFileSync } from 'node:fs'
import { beforeAll, describe, expect, it } from 'vitest'
import { localEnvironment } from '@hospital/persistence'
// `run.ts` NÃO é importado aqui, e a ausência é deliberada: ele é um script
// com efeito, e importá-lo executaria a medição uma segunda vez, em paralelo
// com a deste arquivo, disputando as portas dos serviços filhos. O caminho do
// artefato mora em `measure.ts`, que não faz nada ao ser carregado.
import { measurePatientHistory, RESULTS_PATH, type PatientHistoryResults } from './measure.ts'

const committed = JSON.parse(readFileSync(RESULTS_PATH, 'utf8')) as PatientHistoryResults

// A medição roda num `beforeAll` e não no topo do módulo: o repositório
// compila para CommonJS, onde `await` de primeiro nível não existe, e o
// `yarn build` recusa.
let measured: PatientHistoryResults

beforeAll(async () => {
  measured = await measurePatientHistory(localEnvironment())
})

describe('the committed artefact is what the code produces', () => {
  it('matches field for field', () => {
    expect(measured).toEqual(committed)
  })

  it('serialises to the same bytes, which is what the CI guard compares', () => {
    // O guarda do CI é `git diff --exit-code` depois da regeneração. Se a
    // forma do JSON (ordem de chave, indentação) oscilasse, ele ficaria
    // vermelho sem ninguém ter mudado nada — e a reação a um guarda assim é
    // desligá-lo.
    expect(`${JSON.stringify(measured, null, 2)}\n`).toBe(readFileSync(RESULTS_PATH, 'utf8'))
  })
})

describe('the denied JOIN is inside the JSON, with its control', () => {
  it('records the SQLSTATE and not the message', () => {
    expect(committed.deniedJoin.sqlstate).toBe('42501')
    expect(committed.deniedJoin.outcome).toBe('denied')
    expect(committed.deniedJoin.messageRecorded).toBe(false)
    // A identidade da conexão entra no artefato: uma negação obtida como
    // superusuário seria impossível, e uma obtida como outro papel não diria
    // nada sobre o `ehr`.
    expect(committed.deniedJoin.connectedAs).toEqual({
      currentUser: 'ehr_app',
      isSuperuser: false,
    })
  })

  it('records the control that makes the denial mean something', () => {
    // Sem o controle, "a consulta falhou" poderia significar "a consulta está
    // errada". Com ele: a consulta é a mesma, os dados estão lá, e o que a
    // impede é permissão.
    expect(committed.deniedJoin.control.outcome).toBe('ok')
    expect(committed.deniedJoin.control.rows).toBeGreaterThan(0)
    expect(committed.deniedJoin.control.answer.length).toBe(committed.deniedJoin.control.rows)
  })
})

describe('the torn read is forced, not raced', () => {
  it('reports a combination the database never held', () => {
    const torn = committed.tornRead
    expect(torn.theObservedCombinationWasNeverInTheDatabase).toBe(true)
    // E o que o torna verdade, por extenso: o observado não é o estado
    // anterior nem o posterior.
    expect(torn.observed.statusReportedByTheEhr).toBe(torn.databaseBeforeTheWrite.status)
    expect(torn.observed.dispensationReportedByThePharmacy).toBe(
      torn.databaseAfterTheWrite.dispensationId,
    )
    expect(torn.databaseBeforeTheWrite.dispensationId).toBeNull()
    expect(torn.databaseAfterTheWrite.status).toBe('fulfilled')
  })

  it('CONTROL: the same fan-out without the interleaved write is consistent', () => {
    // Sem este controle, o rasgo poderia ser um defeito da composição em vez
    // de consequência do interleaving.
    expect(committed.tornRead.control.consistent).toBe(true)
    expect(committed.tornRead.control.observed.statusReportedByTheEhr).toBe('fulfilled')
    expect(committed.tornRead.control.observed.dispensationReportedByThePharmacy).not.toBeNull()
  })
})

describe('the bytes are counted twice, independently', () => {
  it('matches what the client received with what each server declared', () => {
    // A resposta ao "uma contagem de bytes que inclui a bancada". Duas
    // medições do mesmo número: o comprimento do corpo recebido e o
    // `content-length` escrito pelo servidor.
    for (const call of committed.strategies.fan_out.calls) {
      expect(call.responseBytes, call.target).toBe(call.declaredContentLength)
    }
    expect(committed.strategies.fan_out.calls.length).toBe(2)
  })

  it('adds up to the published totals', () => {
    const calls = committed.strategies.fan_out.calls
    const ehr = calls.filter((call) => call.service === 'ehr')
    const pharmacy = calls.filter((call) => call.service === 'pharmacy')
    expect(committed.strategies.fan_out.responseBytes.ehr).toBe(
      ehr.reduce((sum, call) => sum + call.responseBytes, 0),
    )
    expect(committed.strategies.fan_out.responseBytes.pharmacy).toBe(
      pharmacy.reduce((sum, call) => sum + call.responseBytes, 0),
    )
    expect(committed.strategies.fan_out.responseBytes.total).toBe(
      committed.strategies.fan_out.responseBytes.ehr +
        committed.strategies.fan_out.responseBytes.pharmacy,
    )
  })

  it('counts no byte of the harness: the totals are exactly the two bodies', () => {
    const sum = committed.strategies.fan_out.calls.reduce(
      (total, call) => total + call.declaredContentLength,
      0,
    )
    expect(committed.strategies.fan_out.responseBytes.total).toBe(sum)
  })
})

describe('the fan-out answers the same question the JOIN would have answered', () => {
  it('agrees with the privileged cross-schema query', () => {
    // O `sameDataGuard`, herdado do benchmark de idas e voltas do irmão. Sem
    // ele, uma estratégia poderia estar respondendo MENOS e ganhando por isso.
    expect(committed.strategies.fan_out.sameDataGuard.agrees).toBe(true)
    expect(committed.strategies.fan_out.sameDataGuard.prescriptionIds).toEqual(
      committed.deniedJoin.control.answer.map((entry) => entry.prescriptionId),
    )
  })

  it('needs two sequential requests and can parallelise none of them', () => {
    const fanOut = committed.strategies.fan_out
    expect(fanOut.requests).toBe(2)
    expect(fanOut.sequentialRequests).toBe(fanOut.requests)
    expect(fanOut.parallelisableRequests).toBe(0)
    // E a razão viaja junto com o número.
    expect(fanOut.whyNothingIsParallelisable).toMatch(/no notion of a patient/)
  })
})

describe('services that must be up, measured by bringing one down', () => {
  it('counts one service per name, and the names are the two that exist', () => {
    expect(committed.strategies.fan_out.serviceNames).toEqual(['ehr', 'pharmacy'])
    expect(committed.strategies.fan_out.servicesThatMustBeUp).toBe(
      committed.strategies.fan_out.serviceNames.length,
    )
  })

  it('completes with both up and fails with the pharmacy down', () => {
    expect(committed.serviceOutage.withEveryServiceUp.completed).toBe(true)
    expect(committed.serviceOutage.withThePharmacyDown.completed).toBe(false)
    expect(committed.serviceOutage.withThePharmacyDown.failedAtService).toBe('pharmacy')
    expect(committed.serviceOutage.withThePharmacyDown.errorCode).toBe('ECONNREFUSED')
  })
})

describe('what the artefact declares it does not have', () => {
  it('has no read model column, and names the phase that brings it', () => {
    expect(committed.comparison.readModel.available).toBe(false)
    expect(committed.comparison.readModel.arrivesInPhase).toBe(4)
  })

  it('carries no instant anywhere, because every unit here is discrete', () => {
    // A regra do plano: "nenhum milissegundo entra nesses arquivos". Um campo
    // de tempo tornaria o artefato irreprodutível, e o guarda do CI começaria
    // a acusar mudanças que ninguém fez.
    const serialised = readFileSync(RESULTS_PATH, 'utf8')
    expect(serialised).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
    expect(serialised).not.toMatch(/"(ms|millis|milliseconds|durationMs|elapsed)"/)
  })

  it('CONSTRUCTED FAILURE: that scan does catch an instant', () => {
    expect('"at":"2026-03-01T09:00:00.000Z"').toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
  })
})
