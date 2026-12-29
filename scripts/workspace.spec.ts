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
import { APPLICATION_ROLES, MIGRATION_ROLES, SEEDED_STOCK } from '@hospital/persistence'
import { CountingClock, isoUtc } from '@hospital/messaging'
import { PRESCRIPTION_FLOW_ROUTING_KEYS } from '@hospital/ehr'
import { RESERVE_STOCK_CONSUMER } from '@hospital/pharmacy'

describe('the workspace packages resolve by their published names', () => {
  it('resolves @hospital/contracts', () => {
    expect(EXCHANGE).toBe('hospital.events')
    expect(EVENT_TYPES.length).toBe(4)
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

  it('resolves the two services, which is what makes the first gain demonstrable', () => {
    // Antes da Fase 1 não havia CONSUMIDOR do contrato, e a segunda metade do
    // ganho nº 1 do monorepo estava declarada como não demonstrável. Agora os
    // dois serviços importam `@hospital/contracts`, e o `tsc` da raiz cruza os
    // três numa execução só.
    expect(PHARMACY_SERVICE_NAME).toBe('hospital.pharmacy.v1.PharmacyCommandService')
    expect([...PRESCRIPTION_FLOW_ROUTING_KEYS]).toEqual([
      'prescription.created',
      'dispensation.confirmed',
    ])
    expect(RESERVE_STOCK_CONSUMER).toBe('pharmacy.reserve-stock')
  })

  it('resolves @hospital/persistence', () => {
    expect([...APPLICATION_ROLES]).toEqual([
      'ehr_app',
      'pharmacy_app',
      'laboratory_app',
      'readmodel_app',
    ])
    expect(MIGRATION_ROLES).toHaveLength(6)
    expect(SEEDED_STOCK.map((item) => item.medicationId)).toEqual([
      'MED-00001',
      'MED-00002',
      'MED-00003',
      'MED-00004',
    ])
  })
})
