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

/** A queda do próprio modelo de leitura, lida do artefato. */
function readModelOutage(): PatientHistoryResults['serviceOutage']['readModel']['whenItIsItselfKilled'] {
  return committed.serviceOutage.readModel.whenItIsItselfKilled
}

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

describe('the second strategy answers the same question, in one request and one read', () => {
  it('needs one request, in one wave, against one service', () => {
    const readModel = committed.strategies.read_model
    expect(readModel.available).toBe(true)
    expect(readModel.requests).toBe(1)
    expect(readModel.waves).toBe(1)
    expect(readModel.requestsOnTheLongestChain).toBe(1)
    expect(readModel.requestsThatCanShareAWave).toBe(1)
    expect(readModel.callsByWave).toEqual([{ wave: 1, services: ['readmodel'] }])
    expect(readModel.serviceNames).toEqual(['readmodel'])
  })

  it('answers with ONE database read, counted by the driver and not by the harness', () => {
    // O NÚMERO É A ALEGAÇÃO INTEIRA DESTA FASE. Ele vem de um contador que o
    // Kysely incrementa dentro do processo do modelo de leitura, lido por
    // diferença em volta da chamada — e o gerador RECUSA PUBLICAR se der
    // diferente de um.
    expect(committed.strategies.read_model.readsToAnswer).toBe(1)
    expect(committed.strategies.read_model.howTheReadsAreCounted).toMatch(/Kysely driver/)
  })

  it('counts its bytes twice, independently, like the other column', () => {
    for (const call of committed.strategies.read_model.calls) {
      expect(call.responseBytes, call.target).toBe(call.declaredContentLength)
    }
    expect(committed.strategies.read_model.calls.length).toBe(1)
    expect(committed.strategies.read_model.responseBytes.total).toBe(
      committed.strategies.read_model.calls[0]?.responseBytes,
    )
  })

  it('AND THE BYTES ARE DECLARED NOT COMPARABLE, which is the honest half', () => {
    // A tentação óbvia seria publicar a diferença de bytes como economia. Ela
    // não é: o fan-out carrega tudo o que os três serviços devolvem e o
    // modelo de leitura carrega exatamente a resposta. O artefato diz isso em
    // dois lugares, e os dois são asseridos.
    expect(committed.strategies.read_model.whyTheseBytesAreNotASaving).toMatch(/NOT a saving/)
    const bytes = committed.comparison.rows.find((row) => row.field === 'responseBytes')
    expect(bytes?.comparable).toBe(false)
    expect(bytes?.note).toMatch(/NOT A SAVING/)
  })
})

describe('the sameDataGuard compares the two strategies, not a normalised version of them', () => {
  it('agrees with the privileged query AND with the fan-out', () => {
    expect(committed.strategies.read_model.sameDataGuard.agrees).toBe(true)
    expect(committed.strategies.read_model.sameDataGuard.agreesWithTheFanOut).toBe(true)
    expect(committed.comparison.answeredIdentically).toBe(true)
  })

  it('compares the WHOLE entry and not just the ids', () => {
    // A ARMADILHA QUE ESTE TESTE EXISTE PARA PEGAR: um guarda que comparasse
    // só os conjuntos de identificadores deixaria passar a divergência mais
    // provável de todas — uma projeção que conhece a prescrição e não conhece
    // a dispensação dela. As três respostas têm de concordar campo a campo.
    const truth = committed.deniedJoin.control.answer
    const readModel = committed.strategies.read_model.answer.entries
    expect(readModel.length).toBe(truth.length)
    for (const entry of truth) {
      const found = readModel.find(
        (candidate) => candidate.kind === entry.kind && candidate.entryId === entry.entryId,
      )
      expect(found, `${entry.kind} ${entry.entryId}`).toBeDefined()
      expect(found?.status, entry.entryId).toBe(entry.status)
      expect(found?.linkedId, entry.entryId).toBe(entry.linkedId)
    }
    // E o controle: há de fato um vínculo para divergir. Um conjunto em que
    // todo `linkedId` fosse nulo tornaria a asserção acima verdadeira sem
    // dizer nada.
    expect(truth.filter((entry) => entry.linkedId !== null).length).toBeGreaterThan(0)
  })

  it('ran with the projection quiescent, which is the condition of the comparison', () => {
    expect(committed.staleness.afterDrivingTheConsumer.eventsBehind).toBe(0)
  })
})

describe('the read model is BEHIND right after a write, and converges only when driven', () => {
  it('starts at zero, so "it fell behind" is about the write and not about the start', () => {
    expect(committed.staleness.beforeTheWrite.eventsBehind).toBe(0)
  })

  it('is behind by at least one event immediately after the write', () => {
    // O NÚMERO É MAIOR QUE ZERO, e o gerador recusa publicar se não for. É a
    // sexta armadilha do plano — "consistência eventual demonstrada com uma
    // leitura que está sempre fresca" — impedida por construção.
    expect(committed.staleness.afterTheWriteBeforeDriving.eventsBehind).toBeGreaterThan(0)
    expect(committed.staleness.measuredIn).toMatch(/never milliseconds/)
  })

  it('AND THE LAG IS VISIBLE IN THE ANSWER, not only in a counter', () => {
    // Um contador que diga "atrasado" enquanto as duas respostas concordam
    // não prova nada. O que prova é a prescrição nova estar de um lado e não
    // estar do outro, NO MESMO INSTANTE.
    expect(committed.staleness.afterTheWriteBeforeDriving.knowsTheNewPrescription).toBe(false)
    expect(committed.staleness.afterTheWriteBeforeDriving.writeSideKnowsIt).toBe(true)
  })

  it('THE FINDING: the stale answer is a state the database HELD, unlike the torn read', () => {
    // As duas estratégias erram de formas diferentes, e esta é a diferença.
    // O fan-out devolve uma combinação que o banco nunca teve; o modelo de
    // leitura devolve um estado anterior, inteiro.
    expect(committed.staleness.afterTheWriteBeforeDriving.staleAnswerIsAStateTheDatabaseHeld).toBe(
      true,
    )
    expect(committed.tornRead.theObservedCombinationWasNeverInTheDatabase).toBe(true)
  })

  it('converges when the consumer is driven, and not before', () => {
    expect(committed.staleness.afterDrivingTheConsumer.eventsApplied).toBeGreaterThan(0)
    expect(committed.staleness.afterDrivingTheConsumer.eventsBehind).toBe(0)
    expect(committed.staleness.afterDrivingTheConsumer.knowsTheNewPrescription).toBe(true)
    expect(committed.staleness.afterDrivingTheConsumer.agreesWithThePrivilegedQuery).toBe(true)
  })

  it('declares what the count does NOT see', () => {
    expect(committed.staleness.whatThisCountDoesNotSee).toMatch(/service outbox/)
  })
})

describe('reprocessing: the projection rebuilt from zero produces the same read model', () => {
  it('empties the answer table before replaying, and the zero is measured', () => {
    // O CAMPO QUE SEPARA A PROVA DO TEATRO. A projeção é idempotente, então
    // um reprocessamento que reaplicasse por cima das linhas antigas
    // devolveria o mesmo resultado sem nunca ter reconstruído nada. O zero é
    // medido DENTRO da transação, entre o DELETE e a reaplicação.
    expect(committed.reprocessing.rowsAfterClear).toBe(0)
    expect(committed.reprocessing.rowsBefore).toBeGreaterThan(0)
    expect(committed.reprocessing.rowsAfterReplay).toBe(committed.reprocessing.rowsBefore - 1)
  })

  it('kills a poison row that no journal entry can produce', () => {
    // A segunda metade da mesma defesa, e a que não depende de contar linhas:
    // uma linha escrita direto na tabela de resposta tem de SUMIR. Um
    // reprocessamento que só reaplicasse a deixaria lá.
    expect(committed.reprocessing.poisonRow.presentBeforeTheRebuild).toBe(true)
    expect(committed.reprocessing.poisonRow.survivedTheRebuild).toBe(false)
  })

  it('reproduces the legitimate rows field for field', () => {
    expect(committed.reprocessing.identical).toBe(true)
    expect(committed.reprocessing.answerAfter).toEqual(committed.reprocessing.answerBefore)
    expect(committed.reprocessing.journalEntriesReplayed).toBeGreaterThan(0)
  })

  it('declares what the rebuild does NOT prove', () => {
    expect(committed.reprocessing.whatThisDoesNotProve).toMatch(/journal itself/)
  })
})

describe('the read model answers with the three services dead', () => {
  it('completes with all three down, and the answer is the same one', () => {
    const readModel = committed.serviceOutage.readModel
    expect(readModel.withTheThreeServicesDown.completed).toBe(true)
    expect(readModel.withTheThreeServicesDown.entries).toBeGreaterThan(0)
    expect(readModel.withTheThreeServicesDown.answerIsTheSameAsWithEverythingUp).toBe(true)
  })

  it('fails when IT is killed, which is what makes the one mean something', () => {
    // Sem esta metade, "um serviço precisa estar de pé" seria uma contagem
    // sobre uma lista. Aqui ela é medida: o processo morre e a resposta acaba.
    expect(readModelOutage().completed).toBe(false)
    expect(readModelOutage().killed).toBe('readmodel')
    expect(readModelOutage().failedAtService).toBe('readmodel')
    expect(readModelOutage().errorCode).toBe('ECONNREFUSED')
    expect(committed.serviceOutage.readModel.servicesThatMustBeUp).toBe(1)
    expect(committed.strategies.read_model.servicesThatMustBeUp).toBe(1)
  })
})

describe('the comparison publishes both columns, with the caveats attached', () => {
  it('names the fan-out as still executable, and the file still measures it', () => {
    // A §7.3 do plano: "o erro fácil seria apagar o fan-out quando o modelo
    // de leitura chegar. Ele fica." As duas estratégias estão no mesmo
    // arquivo, as duas medidas na mesma execução.
    expect(Object.keys(committed.strategies).sort()).toEqual(['fan_out', 'read_model'])
    expect(committed.strategies.fan_out.available).toBe(true)
    expect(committed.strategies.read_model.available).toBe(true)
    expect(committed.comparison.theFanOutIsStillExecutable).toMatch(/BOTH strategies/)
  })

  it('marks as not comparable exactly the two rows that are not', () => {
    const notComparable = committed.comparison.rows
      .filter((row) => !row.comparable)
      .map((row) => row.field)
      .sort()
    expect(notComparable).toEqual(['databaseReadsToAnswer', 'responseBytes'])
    // E o piso: uma tabela que encolhesse deixaria a asserção acima verdadeira
    // sobre menos linhas.
    expect(committed.comparison.rows.length).toBe(6)
  })

  it('puts the two failure modes side by side instead of choosing a winner', () => {
    expect(committed.comparison.whatEachOneGetsWrong).toMatch(/Stale and consistent against fresh and torn/)
  })
})

describe('A PUBLISHED CLAIM THAT DIED: "there is no second column yet"', () => {
  it('no longer declares the read model absent, because it is not', () => {
    // `comparison.readModel.available === false` e `arrivesInPhase === 4`
    // foram asseridos desde a Fase 1. Os dois campos NÃO existem mais: eles
    // descreviam uma ausência que deixou de existir, e mantê-los com
    // significado novo seria a forma mais silenciosa de um artefato passar a
    // mentir — a mesma lição que a Fase 3 pagou com `sequentialRequests`.
    //
    // A troca está declarada no `$comment` do `results.json`, e este teste é
    // a versão executável dela.
    expect(committed.comparison).not.toHaveProperty('readModel')
    expect(committed.comparison.sameQuestion).toMatch(/both strategies/)
  })

  it('and the $comment says it died, and why', () => {
    const comment = committed.$comment.join(' ')
    expect(comment).toMatch(/UM CAMPO FOI SUBSTITUIDO NESTA FASE/)
    expect(comment).toMatch(/comparison.readModel/)
  })
})

describe('what the artefact declares it does not have', () => {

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
