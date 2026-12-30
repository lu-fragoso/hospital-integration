// O INJETOR DE FALHA, testado como o plano o exige: EXPLÍCITO, CHAVEADO POR
// SAGA, E SEM SORTEIO.
//
// A varredura do fim é a parte que não se consegue escrever depois: ela lê os
// arquivos DESTE diretório e falha se encontrar `Math.random`, `Date.now`,
// `new Date()` ou `setTimeout`. A proibição é do plano — "um injetor
// probabilístico produz uma suíte intermitente, e suíte intermitente é
// desligada em duas semanas" — e sem a varredura ela seria um comentário que
// uma sessão futura, com pressa, desfaria em três linhas.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PHARMACY_RPC_NAMES } from '@hospital/contracts'
import { stripComments } from '../../../scripts/source-scan.ts'
import {
  faultInjectionEnabledIn,
  parseFaultPlan,
  FaultPlan,
  InvalidFaultPlan,
} from './plan.ts'
import { faultInjectingStepInvocation, stepOfGrpcPath } from './boundaries.ts'
import { ReserveStock } from '../steps/reserve-stock.ts'
import { emptyContext } from '../context.ts'

describe('a fault plan is read literally, and refuses what is not a plan', () => {
  it('reads an entry with its saga, its step, its attempt and its fault', () => {
    expect(
      parseFaultPlan([
        { sagaId: 'SAGA-O-00001', step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
      ]),
    ).toEqual([
      { sagaId: 'SAGA-O-00001', step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
    ])
  })

  it('refuses a step that is not one of the seven', () => {
    // O ERRO QUE MAIS IMPORTA. Um passo escrito errado faria a injeção
    // simplesmente nunca acontecer, e o cenário de compensação passaria verde
    // por nunca ter falhado — a armadilha nº 1 do projeto na forma mais
    // silenciosa que ela tem aqui.
    expect(() =>
      parseFaultPlan([
        { sagaId: 'SAGA-O-00001', step: 'confirm_dispensation', attempt: 1, fault: 'unavailable' },
      ]),
    ).toThrow(InvalidFaultPlan)
  })

  it('refuses an entry with no saga, because a plan is keyed by saga', () => {
    expect(() =>
      parseFaultPlan([{ step: 'ReserveStock', attempt: 1, fault: 'unavailable' }]),
    ).toThrow(/keyed by saga/)
  })

  it('refuses an attempt that is not a counting number, and a fault it cannot produce', () => {
    expect(() =>
      parseFaultPlan([
        { sagaId: 'S', step: 'ReserveStock', attempt: 0, fault: 'unavailable' },
      ]),
    ).toThrow(/attempt number starting at 1/)
    expect(() =>
      parseFaultPlan([{ sagaId: 'S', step: 'ReserveStock', attempt: 1, fault: 'slow' }]),
    ).toThrow(/produces unavailable and nothing else/)
  })
})

describe('the plan is keyed by saga and counts attempts per step', () => {
  it('fails exactly the planned attempt and lets the next one through', () => {
    const plan = new FaultPlan(true)
    plan.register([
      { sagaId: 'SAGA-O-00001', step: 'ConfirmDispensation', attempt: 1, fault: 'unavailable' },
    ])
    expect(plan.shouldFail('SAGA-O-00001', 'ConfirmDispensation')).toEqual({
      attempt: 1,
      fault: 'unavailable',
    })
    expect(plan.shouldFail('SAGA-O-00001', 'ConfirmDispensation')).toBeNull()
    expect(plan.attemptsSeen('SAGA-O-00001', 'ConfirmDispensation')).toBe(2)
  })

  it('does not let one saga interfere with another', () => {
    // Dois cenários contra o mesmo processo. Sem a chave por saga, o plano de
    // um derrubaria a chamada do outro e as duas falhas seriam contadas no
    // mesmo balde.
    const plan = new FaultPlan(true)
    plan.register([
      { sagaId: 'SAGA-O-00001', step: 'ReserveStock', attempt: 1, fault: 'unavailable' },
    ])
    expect(plan.shouldFail('SAGA-O-00002', 'ReserveStock')).toBeNull()
    expect(plan.shouldFail('SAGA-O-00001', 'ReserveStock')).not.toBeNull()
  })

  it('counts attempts per step, not per saga', () => {
    const plan = new FaultPlan(true)
    plan.register([
      { sagaId: 'SAGA-00003', step: 'ReleaseReservation', attempt: 1, fault: 'unavailable' },
    ])
    expect(plan.shouldFail('SAGA-00003', 'ConfirmDispensation')).toBeNull()
    // A tentativa de `ReleaseReservation` continua sendo a PRIMEIRA, mesmo
    // depois de outro passo ter passado pelo limite.
    expect(plan.shouldFail('SAGA-00003', 'ReleaseReservation')).toEqual({
      attempt: 1,
      fault: 'unavailable',
    })
  })

  it('forgets one saga without forgetting the others', () => {
    const plan = new FaultPlan(true)
    plan.register([
      { sagaId: 'A', step: 'ReserveStock', attempt: 1, fault: 'unavailable' },
      { sagaId: 'B', step: 'ReserveStock', attempt: 1, fault: 'unavailable' },
    ])
    plan.clear('A')
    expect(plan.registered.map((entry) => entry.sagaId)).toEqual(['B'])
    expect(plan.shouldFail('A', 'ReserveStock')).toBeNull()
    expect(plan.shouldFail('B', 'ReserveStock')).not.toBeNull()
  })
})

describe('with the injector disabled, nothing happens and nothing is counted', () => {
  it('answers null and does not advance the attempt counter', () => {
    // O contador NÃO avança de propósito: se avançasse, o controle negativo
    // passaria a diferir do cenário em mais do que uma coisa.
    const plan = new FaultPlan(false)
    plan.register([{ sagaId: 'A', step: 'ReserveStock', attempt: 1, fault: 'unavailable' }])
    expect(plan.shouldFail('A', 'ReserveStock')).toBeNull()
    expect(plan.attemptsSeen('A', 'ReserveStock')).toBe(0)
  })

  it('is enabled only by the exact environment value, never by truthiness', () => {
    expect(faultInjectionEnabledIn({ HOSPITAL_FAULT_INJECTION: 'on' })).toBe(true)
    expect(faultInjectionEnabledIn({ HOSPITAL_FAULT_INJECTION: 'true' })).toBe(false)
    expect(faultInjectionEnabledIn({ HOSPITAL_FAULT_INJECTION: '1' })).toBe(false)
    expect(faultInjectionEnabledIn({})).toBe(false)
  })

  it('lets the step run untouched when the invocation is wrapped but disabled', async () => {
    const plan = new FaultPlan(false)
    plan.register([{ sagaId: 'SAGA-00003', step: 'ReserveStock', attempt: 1, fault: 'unavailable' }])
    let ran = false
    const invoke = faultInjectingStepInvocation(plan, async () => {
      ran = true
      return {}
    })
    await invoke(ReserveStock, emptyContext('SAGA-00003'))
    expect(ran).toBe(true)
  })

  it('CONTROL: the same wrapper, enabled, stops the step from running', async () => {
    const plan = new FaultPlan(true)
    plan.register([{ sagaId: 'SAGA-00003', step: 'ReserveStock', attempt: 1, fault: 'unavailable' }])
    let ran = false
    const invoke = faultInjectingStepInvocation(plan, async () => {
      ran = true
      return {}
    })
    await expect(invoke(ReserveStock, emptyContext('SAGA-00003'))).rejects.toThrow(
      /was made UNAVAILABLE at the AMQP boundary/,
    )
    expect(ran).toBe(false)
  })
})

describe('the gRPC boundary names the step from the method, with no map in between', () => {
  it('reads every pharmacy RPC as the step it performs', () => {
    for (const rpc of PHARMACY_RPC_NAMES) {
      expect(stepOfGrpcPath(`/hospital.pharmacy.v1.PharmacyCommandService/${rpc}`)).toBe(rpc)
    }
  })

  it('answers null for a method that is not a step', () => {
    expect(stepOfGrpcPath('/grpc.health.v1.Health/Check')).toBeNull()
  })
})

describe('nothing in this directory is probabilistic or temporal', () => {
  const FORBIDDEN = [
    { pattern: /Math\.random/, why: 'a probabilistic injector produces an intermittent suite' },
    { pattern: /Date\.now/, why: 'the injector must not read a clock' },
    { pattern: /new Date\(\s*\)/, why: 'the injector must not read a clock' },
    { pattern: /setTimeout/, why: 'a fault produced by waiting is a fault measured by the machine' },
  ]

  // OS COMENTÁRIOS SÃO RETIRADOS ANTES DA VARREDURA, e a função é a MESMA
  // que o guarda de relógio da Fase 1 usa. A razão é concreta: os arquivos
  // deste diretório EXPLICAM por que não há sorteio, e a explicação cita
  // `Math.random()` por extenso. Uma varredura que lesse o comentário
  // ficaria vermelha sobre a própria proibição — e a correção óbvia seria
  // apagar o comentário, que é o oposto do que se quer.
  const files = readdirSync(__dirname)
    .filter((entry) => entry.endsWith('.ts') && !entry.endsWith('.spec.ts'))
    .map((entry) => ({
      entry,
      text: stripComments(readFileSync(join(__dirname, entry), 'utf8')),
    }))

  it('reads a floor of source files, so the scan is not green over nothing', () => {
    expect(files.length).toBeGreaterThanOrEqual(3)
    expect(files.map((file) => file.entry).sort()).toEqual([
      'boundaries.ts',
      'plan.ts',
      'routes.ts',
    ])
  })

  for (const { pattern, why } of FORBIDDEN) {
    it(`finds no ${pattern.source}: ${why}`, () => {
      const offenders = files.filter((file) => pattern.test(file.text)).map((file) => file.entry)
      expect(offenders).toEqual([])
    })
  }

  it('CONSTRUCTED FAILURE: a real call survives the comment stripping', () => {
    const code = 'export function pick() {\n  return Math.random() < 0.5\n}'
    expect(FORBIDDEN.some((rule) => rule.pattern.test(stripComments(code)))).toBe(true)
  })

  it('CONTROL: the comment that explains the ban is not a violation of it', () => {
    // Sem este controle a varredura seria apenas mais frouxa; com ele, a
    // frouxidão fica medida.
    const comment = '// proibido Math.random(), proibido setTimeout, proibido Date.now()'
    expect(FORBIDDEN.some((rule) => rule.pattern.test(stripComments(comment)))).toBe(false)
  })
})
