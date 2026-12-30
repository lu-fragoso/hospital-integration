// O ARTEFATO DA §7.3, conferido contra o que o código produz AGORA.
//
// Este arquivo MEDE DE NOVO — sobe os três serviços, reinicia o banco, roda as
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
      torn.databaseAfterTheWrite.linkedId,
    )
    expect(torn.databaseBeforeTheWrite.linkedId).toBeNull()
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
    // TRÊS CHAMADAS DESDE A FASE 3, e o literal está aqui para que uma
    // chamada que desaparecesse deixasse o laço verde sobre menos do que ele
    // promete.
    expect(committed.strategies.fan_out.calls.length).toBe(3)
  })

  it('adds up to the published totals, one subtotal per service', () => {
    const fanOut = committed.strategies.fan_out
    for (const service of ['ehr', 'laboratory', 'pharmacy'] as const) {
      expect(fanOut.responseBytes[service], service).toBe(
        fanOut.calls
          .filter((call) => call.service === service)
          .reduce((sum, call) => sum + call.responseBytes, 0),
      )
    }
    expect(fanOut.responseBytes.total).toBe(
      fanOut.responseBytes.ehr + fanOut.responseBytes.laboratory + fanOut.responseBytes.pharmacy,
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
    // A COMPARAÇÃO É SOBRE AS DUAS LISTAS, não só sobre as prescrições: desde
    // a Fase 3 a pergunta inclui os exames, e um guarda que olhasse só metade
    // deixaria a outra metade poder divergir em silêncio.
    expect(committed.strategies.fan_out.sameDataGuard.entryIds).toEqual(
      committed.deniedJoin.control.answer.map((entry) => entry.entryId),
    )
    expect(committed.strategies.fan_out.sameDataGuard.entryIds.length).toBeGreaterThan(2)
  })

  it('needs three requests in two waves, and two of them can share a wave', () => {
    const fanOut = committed.strategies.fan_out
    expect(fanOut.requests).toBe(3)
    expect(fanOut.waves).toBe(2)
    expect(fanOut.requestsOnTheLongestChain).toBe(2)
    expect(fanOut.requestsThatCanShareAWave).toBe(2)
    // E a razão viaja junto com o número, dos dois lados: por que uma pode
    // sobrepor e por que a outra não pode.
    expect(fanOut.whatOverlapsAndWhatCannot).toMatch(/does not wait for anybody/)
    expect(fanOut.whatOverlapsAndWhatCannot).toMatch(/cannot start before the EHR answers/)
  })

  it('puts the two independent calls in wave 1 and the dependent one in wave 2', () => {
    // O CAMPO `wave` NÃO É DECORAÇÃO: ele é o que o medidor EXECUTA. A rodada
    // 1 sai com `Promise.allSettled`, de verdade. Sem esta asserção, `waves`
    // poderia ser um número escrito à mão sobre um código sequencial.
    expect(committed.strategies.fan_out.callsByWave).toEqual([
      { wave: 1, services: ['ehr', 'laboratory'] },
      { wave: 2, services: ['pharmacy'] },
    ])
  })
})

describe('services that must be up, measured by bringing each one down', () => {
  it('counts one service per name, and the names are the three that exist', () => {
    expect(committed.strategies.fan_out.serviceNames).toEqual(['ehr', 'laboratory', 'pharmacy'])
    expect(committed.strategies.fan_out.servicesThatMustBeUp).toBe(3)
    expect(committed.strategies.fan_out.servicesThatMustBeUp).toBe(
      committed.strategies.fan_out.serviceNames.length,
    )
  })

  it('completes with everything up and fails once per service killed', () => {
    expect(committed.serviceOutage.withEveryServiceUp.completed).toBe(true)
    expect(committed.serviceOutage.withEveryServiceUp.prescriptions).toBeGreaterThan(0)
    expect(committed.serviceOutage.withEveryServiceUp.exams).toBeGreaterThan(0)
    // UMA QUEDA POR SERVIÇO, da última rodada para a primeira. Morto o
    // Laboratório, a rodada 1 já falha e a chamada à Farmácia nunca sairia —
    // a ordem inversa é o que torna cada queda observável no seu serviço.
    expect(committed.serviceOutage.outages.map((outage) => outage.killed)).toEqual([
      'pharmacy',
      'laboratory',
      'ehr',
    ])
    for (const outage of committed.serviceOutage.outages) {
      expect(outage.completed, outage.killed).toBe(false)
      expect(outage.errorCode, outage.killed).toBe('ECONNREFUSED')
    }
  })

  it('names the service that broke, and it is the one that was killed', () => {
    // A asserção que faz o número significar alguma coisa: não basta que a
    // composição tenha falhado três vezes — ela tem de ter falhado NO SERVIÇO
    // QUE MORREU. Sem isto, três falhas no mesmo lugar contariam três.
    for (const outage of committed.serviceOutage.outages) {
      expect(outage.failedAtService, outage.killed).toBe(outage.killed)
    }
  })

  it('derives the count from the outages instead of writing it', () => {
    expect(committed.serviceOutage.servicesThatMustBeUp).toBe(
      committed.serviceOutage.outages.filter((outage) => !outage.completed).length,
    )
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
