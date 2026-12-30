// A MATRIZ DE AUTORIZAÇÃO, ENUMERADA — papel × recurso × ação × relação.
//
// A §7.5 pede "a matriz de testes é (papel × recurso × relação) COM OS CASOS
// DE NEGAÇÃO EXPLÍCITOS — inclusive o que todo mundo esquece: médico lendo
// paciente que não é dele". Este arquivo é essa matriz, e ela é enumerada em
// vez de amostrada: 3 papéis × 4 recursos × 2 ações × 3 relações = 72 casas, e
// TODAS têm valor esperado escrito à mão numa tabela literal.
//
// POR QUE ENUMERAR, E NÃO ESCREVER OS CASOS INTERESSANTES.
//
// Um teste por caso interessante prova os casos que alguém lembrou. A casa que
// ninguém lembrou é exatamente onde mora a permissão acidental — e, numa
// matriz de autorização, "ninguém lembrou" e "ninguém testou" produzem o mesmo
// verde. Com a enumeração, uma regra nova que abra uma casa deixa a tabela
// vermelha; para fechá-la é preciso editar a linha, e a edição aparece no diff
// como o que ela é: uma permissão nova.
//
// A TABELA É LITERAL E NÃO DERIVADA DAS REGRAS. Derivá-la de `POLICY_RULES`
// faria o teste comparar a implementação consigo mesma — o verde mais
// confortável e mais inútil que existe.
import { describe, expect, it } from 'vitest'
import { decide, decideForRole, denialPolicyName, relationOf, POLICY_RULES } from './policy.ts'
import { ACTIONS, RELATIONS, RESOURCES, ROLES, type Relation } from './resources.ts'
import type { Subject } from './claims.ts'

/**
 * A matriz, como texto.
 *
 * Cada linha é `papel.recurso.ação` e cada valor é o veredito nas TRÊS
 * relações, nesta ordem: `self under_care none`.
 */
const MATRIX: Readonly<Record<string, string>> = {
  // ─── MÉDICO ────────────────────────────────────────────────────────────
  // A linha que a §7.5 chama de "a que todo mundo esquece" é a terceira
  // coluna: `none` — o paciente existe e NÃO é dele. Ela é `deny` em todas as
  // linhas do médico, e é a única razão pela qual este RBAC é "no nível do
  // recurso" e não "na rota".
  //
  // `self` também é `deny`: um médico não é paciente de si mesmo nesta
  // plataforma, e a casa existe para que, se um dia for, a mudança seja
  // deliberada.
  'physician.patient_record.read': 'deny allow deny',
  'physician.patient_record.write': 'deny deny deny',
  'physician.prescription.read': 'deny allow deny',
  'physician.prescription.write': 'deny allow deny',
  'physician.exam.read': 'deny allow deny',
  'physician.exam.write': 'deny allow deny',
  // O médico não mexe em estoque. A separação de funções é a regra clínica e
  // é também a regra aqui.
  'physician.pharmacy_command.read': 'deny deny deny',
  'physician.pharmacy_command.write': 'deny deny deny',

  // ─── FARMACÊUTICO ──────────────────────────────────────────────────────
  // "vê prescrições a dispensar e NENHUM prontuário" — as duas primeiras
  // linhas são a segunda metade da frase, e são `deny` nas três relações.
  'pharmacist.patient_record.read': 'deny deny deny',
  'pharmacist.patient_record.write': 'deny deny deny',
  // E a primeira metade: a receita, em qualquer relação. Ver o comentário da
  // regra em `policy.ts` — ele não tem vínculo com o paciente, e a Farmácia
  // nem sequer tem o conceito de paciente.
  'pharmacist.prescription.read': 'allow allow allow',
  // LER NÃO É ESCREVER. Quem emite receita é o médico; o farmacêutico
  // dispensa, e dispensar é comando da Farmácia, não escrita na prescrição.
  'pharmacist.prescription.write': 'deny deny deny',
  'pharmacist.exam.read': 'deny deny deny',
  'pharmacist.exam.write': 'deny deny deny',
  'pharmacist.pharmacy_command.read': 'allow allow allow',
  'pharmacist.pharmacy_command.write': 'allow allow allow',

  // ─── PACIENTE ──────────────────────────────────────────────────────────
  // "vê o SEU registro e nada mais". Primeira coluna `allow`, as outras duas
  // `deny`, em tudo o que ele lê — e `deny` em tudo o que ele escreveria.
  'patient.patient_record.read': 'allow deny deny',
  'patient.patient_record.write': 'deny deny deny',
  'patient.prescription.read': 'allow deny deny',
  'patient.prescription.write': 'deny deny deny',
  'patient.exam.read': 'allow deny deny',
  'patient.exam.write': 'deny deny deny',
  'patient.pharmacy_command.read': 'deny deny deny',
  'patient.pharmacy_command.write': 'deny deny deny',
}

function expected(role: string, resource: string, action: string, relation: Relation): boolean {
  const row = MATRIX[`${role}.${resource}.${action}`]
  if (row === undefined) throw new Error(`the matrix has no row for ${role}.${resource}.${action}`)
  const verdicts = row.split(' ')
  const index = RELATIONS.indexOf(relation)
  const verdict = verdicts[index]
  if (verdict !== 'allow' && verdict !== 'deny') {
    throw new Error(`the row "${row}" has no verdict for the relation "${relation}"`)
  }
  return verdict === 'allow'
}

describe('the matrix covers every cell, and the count is pinned', () => {
  it('has 3 roles, 4 resources, 2 actions and 3 relations', () => {
    // O PINO É CONTRA A ENUMERAÇÃO ENCOLHER. Um papel removido por engano
    // deixaria o laço abaixo verde sobre menos casas, e menos casas é menos
    // asserção com a mesma cara de sucesso.
    expect(ROLES).toHaveLength(3)
    expect(RESOURCES).toHaveLength(4)
    expect(ACTIONS).toHaveLength(2)
    expect(RELATIONS).toHaveLength(3)
  })

  it('writes a verdict for all 24 rows and all 72 cells', () => {
    expect(Object.keys(MATRIX)).toHaveLength(ROLES.length * RESOURCES.length * ACTIONS.length)
    for (const row of Object.values(MATRIX)) {
      expect(row.split(' ')).toHaveLength(RELATIONS.length)
    }
  })

  it('has a row for every combination the enumeration produces', () => {
    for (const role of ROLES) {
      for (const resource of RESOURCES) {
        for (const action of ACTIONS) {
          expect(MATRIX[`${role}.${resource}.${action}`], `${role}.${resource}.${action}`).toBeDefined()
        }
      }
    }
  })
})

describe('every one of the 72 cells decides what the matrix says', () => {
  let cells = 0
  for (const role of ROLES) {
    for (const resource of RESOURCES) {
      for (const action of ACTIONS) {
        for (const relation of RELATIONS) {
          cells += 1
          it(`${role} ${action}s ${resource} with relation ${relation}`, () => {
            const decision = decideForRole(role, resource, action, relation)
            expect(decision.allowed).toBe(expected(role, resource, action, relation))
          })
        }
      }
    }
  }

  it('ran all 72 of them', () => {
    // O PISO DA ENUMERAÇÃO. Sem ele, um laço que deixasse de iterar — por um
    // filtro, por uma lista vazia — produziria zero casos e o bloco inteiro
    // ficaria verde sem ter decidido nada.
    expect(cells).toBe(72)
  })
})

describe('the resource without an owner cannot be discriminated by relation', () => {
  it('collapses every requested relation to "none" for pharmacy_command', () => {
    // ISTO NÃO É UM DEFEITO DA MATRIZ, É INFORMAÇÃO. Um comando de estoque não
    // é de paciente nenhum, e por isso as três colunas de `pharmacy_command`
    // são iguais nas oito linhas. A asserção existe para que ninguém leia
    // aquelas linhas como "a relação foi ignorada": ela foi CALCULADA, e deu
    // `none` nas três.
    for (const relation of RELATIONS) {
      for (const role of ROLES) {
        for (const action of ACTIONS) {
          expect(decideForRole(role, 'pharmacy_command', action, relation).relation).toBe('none')
        }
      }
    }
  })
})

describe('the relation is computed, not declared', () => {
  const physician: Subject = {
    id: 'physician',
    roles: ['physician'],
    patientId: null,
    practitionerId: 'CRM/MG 100001',
    patientsUnderCare: ['PAT-0001'],
  }

  it('is under_care for the patient on the list', () => {
    expect(relationOf(physician, { resource: 'exam', id: 'EXM-1', patientId: 'PAT-0001' })).toBe(
      'under_care',
    )
  })

  it('is none for a patient who is not', () => {
    expect(relationOf(physician, { resource: 'exam', id: 'EXM-3', patientId: 'PAT-0002' })).toBe(
      'none',
    )
  })

  it('is none when the owner is unknown, which is why an unknown resource is refused', () => {
    // `patientId: null` é o que o resolvedor de posse devolve para um recurso
    // que não existe, OU para um serviço que não respondeu. Nos dois casos a
    // relação é `none`, e `none` não é concedida a ninguém para exame — é
    // assim que um identificador inexistente deixa de ser um oráculo.
    expect(relationOf(physician, { resource: 'exam', id: 'EXM-9', patientId: null })).toBe('none')
  })

  it('is self before under_care when both would hold', () => {
    const both: Subject = { ...physician, patientId: 'PAT-0001' }
    expect(relationOf(both, { resource: 'exam', id: 'EXM-1', patientId: 'PAT-0001' })).toBe('self')
  })
})

describe('denying is the default, and it has no exception', () => {
  it('refuses a subject with no role this platform knows', () => {
    const stranger: Subject = {
      id: 'stranger',
      roles: [],
      patientId: null,
      practitionerId: null,
      patientsUnderCare: [],
    }
    const decision = decide({
      subject: stranger,
      resource: { resource: 'exam', id: 'EXM-1', patientId: 'PAT-0001' },
      action: 'read',
    })
    expect(decision.allowed).toBe(false)
    expect(decision.policy).toBe(denialPolicyName('exam', 'read'))
  })

  it('names the rule that granted, so the trail says WHICH policy decided', () => {
    const decision = decide({
      subject: {
        id: 'physician',
        roles: ['physician'],
        patientId: null,
        practitionerId: 'CRM/MG 100001',
        patientsUnderCare: ['PAT-0001'],
      },
      resource: { resource: 'exam', id: 'EXM-1', patientId: 'PAT-0001' },
      action: 'read',
    })
    expect(decision.allowed).toBe(true)
    expect(decision.policy).toBe('physician.exam.read')
  })

  it('grants when ANY of the subject roles grants', () => {
    // Um sujeito com dois papéis recebe a união. A alternativa — exigir que
    // todos concedam — faria acrescentar um papel REMOVER acesso, que é o
    // oposto do que "papel" significa.
    const both: Subject = {
      id: 'both',
      roles: ['pharmacist', 'patient'],
      patientId: 'PAT-0002',
      practitionerId: 'CRF/MG 200001',
      patientsUnderCare: [],
    }
    expect(
      decide({
        subject: both,
        resource: { resource: 'prescription', id: 'PRE-1', patientId: 'PAT-0001' },
        action: 'read',
      }).allowed,
    ).toBe(true)
  })

  it('CONSTRUCTED FAILURE: a rule that granted "none" would open a cell the matrix denies', () => {
    // A falha construída da matriz. Ela não muda a regra real — ela mostra o
    // que mudaria se alguém acrescentasse `'none'` às relações de
    // `physician.exam.read`: a casa que hoje é `deny allow deny` passaria a
    // ser `deny allow ALLOW`, e o laço das 72 casas ficaria vermelho nela.
    const rule = POLICY_RULES.find((entry) => entry.name === 'physician.exam.read')
    expect(rule).toBeDefined()
    expect(rule?.relations).toEqual(['under_care'])
    const mutated = { ...rule, relations: ['under_care', 'none'] as const }
    expect(mutated.relations.includes('none')).toBe(true)
    expect(expected('physician', 'exam', 'read', 'none')).toBe(false)
  })
})
