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
// A segunda metade — o build quebrando no consumidor esquecido — não tem como
// ser demonstrada hoje, e a ausência é declarada: não há consumidor. Ela é
// item da definição de pronto da Fase 1, com um commit real identificado no
// README.
//
// GANHO 2 — versão uniforme de dependência. Está em
// `scripts/dependency-versions.spec.ts`, com fixture negativa.
import { describe, expect, it } from 'vitest'
import { EXCHANGE, EVENT_TYPES } from '@hospital/contracts'
import { Crm, Dosage, PrescriptionId } from '@hospital/domain'
import { APPLICATION_ROLES, MIGRATION_ROLES } from '@hospital/persistence'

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

  it('resolves @hospital/persistence', () => {
    expect([...APPLICATION_ROLES]).toEqual([
      'ehr_app',
      'pharmacy_app',
      'laboratory_app',
      'readmodel_app',
    ])
    expect(MIGRATION_ROLES).toHaveLength(6)
  })
})
