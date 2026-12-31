// O monorepo, testado como monorepo.
//
// A §7.7 atribui dois ganhos ao Yarn Workspaces, e o README os alega. Um
// README que alega e um repositório que não verifica é como as duas afirmações
// erradas do irmão sobreviveram.
//
// GANHO 1 — mudar um contrato e os consumidores NO MESMO COMMIT. A
// precondição mecânica é que um pacote consiga importar o outro PELO NOME, e
// que o `tsc` enxergue os dois lados na mesma execução. Este arquivo exercita a
// primeira metade: os três pacotes são importados pelo nome publicado, não por
// caminho relativo. Se o link de workspace quebrar, isto fica vermelho aqui em
// vez de ficar vermelho na Fase 1, dentro de um serviço, misturado com outra
// coisa.
//
// A segunda metade — o build quebrando no consumidor esquecido — passou a ter
// consumidor na Fase 1 e foi DEMONSTRADA com um commit real, identificado no
// README: um campo novo em `packages/contracts/proto/pharmacy.proto`, o
// servidor da Farmácia e o cliente do Prontuário mudados juntos. O que a torna
// verificável de graça é `tsc --noEmit` na raiz cruzando os workspaces de uma
// vez — e `scripts/typescript-coverage.spec.ts` é o guarda que impede o
// `include` de deixar um diretório de fora, o que faria o build passar verde
// sem ter lido o consumidor.
//
// GANHO 2 — versão uniforme de dependência. Está em
// `scripts/dependency-versions.spec.ts`, com fixture negativa.
import { describe, expect, it } from 'vitest'
import { EXCHANGE, EVENT_TYPES, PHARMACY_SERVICE_NAME } from '@hospital/contracts'
import { Crm, Dosage, PrescriptionId } from '@hospital/domain'
import {
  APPLICATION_ROLES,
  MIGRATION_ROLES,
  SEEDED_EXAMS,
  SEEDED_STOCK,
} from '@hospital/persistence'
import { CountingClock, isoUtc } from '@hospital/messaging'
import { EHR_SAGA_QUEUE_BASE } from '@hospital/ehr'
import { COMPOSED_EXAM_QUERY } from '@hospital/laboratory'
import { RESERVE_STOCK_CONSUMER } from '@hospital/pharmacy'
import { PROJECTED_EVENTS, READ_MODEL_QUEUE_BASE } from '@hospital/readmodel'
import { STEP_NAMES } from '@hospital/saga'
import { FORWARD_STEPS } from '@hospital/saga/orchestration'

describe('the workspace packages resolve by their published names', () => {
  it('resolves @hospital/contracts', () => {
    expect(EXCHANGE).toBe('hospital.events')
    expect(EVENT_TYPES.length).toBe(13)
  })

  it('resolves @hospital/domain, and the ported model actually runs here', () => {
    // Não basta importar: o agregado portado tem de FUNCIONAR neste
    // repositório. Se ele dependesse de alguma coisa que só existe no irmão,
    // isto seria o lugar em que se descobriria.
    expect(PrescriptionId.of('PRE-00001')).toBe('PRE-00001')
    expect(Crm.parse('CRM/MG 100001').toString()).toBe('CRM/MG 100001')
    expect(
      Dosage.of({ amount: 500, unit: 'mg', frequencyPerDay: 2, durationDays: 7 }).dailyDose,
    ).toBe(1000)
  })

  it('resolves @hospital/messaging', () => {
    expect(isoUtc(CountingClock.from('2026-03-01T09:00:00.000Z').now())).toBe(
      '2026-03-01T09:00:00.000Z',
    )
  })

  it('resolves the three services, which is what makes the first gain demonstrable', () => {
    // Antes da Fase 1 não havia CONSUMIDOR do contrato, e a segunda metade do
    // ganho nº 1 do monorepo estava declarada como não demonstrável. Agora os
    // TRÊS serviços importam `@hospital/contracts` — o Laboratório carrega o
    // SDL de lá —, e o `tsc` da raiz cruza todos numa execução só.
    expect(PHARMACY_SERVICE_NAME).toBe('hospital.pharmacy.v1.PharmacyCommandService')
    expect(EHR_SAGA_QUEUE_BASE).toBe('ehr.saga-reactions')
    expect(RESERVE_STOCK_CONSUMER).toBe('pharmacy.reserve-stock')
    // A consulta composta é declarada UMA vez, no índice do Laboratório, e
    // três consumidores a usam — dois specs e a demonstração. Três cópias de
    // uma consulta é como duas delas passam a medir outra coisa.
    expect(COMPOSED_EXAM_QUERY).toContain('query ComposedExam($id: ID!)')
  })

  it('resolves @hospital/readmodel, the fifth process and the first that only reads', () => {
    // O QUINTO WORKSPACE, da Fase 4. Ele não é um serviço de negócio e não é
    // infraestrutura de saga: é o lado de leitura, e ele consome os fatos que
    // os TRÊS serviços publicam. A lista de eventos projetados é o binding da
    // fila dele, e ela é literal de propósito — projetar um fato é uma
    // decisão.
    expect(READ_MODEL_QUEUE_BASE).toBe('readmodel.patient-history')
    expect(PROJECTED_EVENTS).toHaveLength(7)
    // E a prova de que o ganho nº 1 do monorepo continua valendo: estes sete
    // nomes vêm de `@hospital/contracts`, e os dois do Laboratório entraram
    // NESTE commit — contrato e consumidores juntos.
    expect(PROJECTED_EVENTS).toContain('exam.reported')
  })

  it('resolves @hospital/saga by its name, and its orchestration by its subpath', () => {
    // O SUBCAMINHO É A FRONTEIRA. `@hospital/saga` dá os sete passos a quem
    // quiser; `@hospital/saga/orchestration` dá a ORDEM deles, e é por isso
    // que a regra `only-the-orchestrator-knows-the-sequence` consegue proibir
    // um serviço de chegar lá. Se os dois entrassem pelo mesmo índice, não
    // haveria onde cortar.
    expect(STEP_NAMES).toHaveLength(7)
    expect(FORWARD_STEPS.map((step) => step.name)).toEqual([
      'CreatePrescription',
      'ReserveStock',
      'ConfirmDispensation',
      'MarkPrescriptionFulfilled',
    ])
  })

  it('resolves @hospital/persistence', () => {
    expect([...APPLICATION_ROLES]).toEqual([
      'ehr_app',
      'pharmacy_app',
      'laboratory_app',
      'readmodel_app',
      'saga_app',
      // O GATEWAY, da Fase 3b. É o único role de aplicação sem schema
      // próprio: ele não tem dado, tem decisão. Ver a migration 014.
      'gateway_app',
    ])
    expect(MIGRATION_ROLES).toHaveLength(8)
    expect(SEEDED_STOCK.map((item) => item.medicationId)).toEqual([
      'MED-00001',
      'MED-00002',
      'MED-00003',
      'MED-00004',
    ])
    expect(SEEDED_EXAMS.map((exam) => exam.examId)).toEqual([
      'EXM-00001',
      'EXM-00002',
      'EXM-00003',
    ])
  })
})
