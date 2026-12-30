// O LOG DE SAGA, LIDO DO POSTGRES DE VERDADE.
//
// Três schemas têm a mesma tabela, com três donos. Este arquivo escreve e lê
// nos três pelo MESMO código — nome não qualificado, resolvido pelo
// `search_path` do role —, porque é assim que `packages/saga` escreve nos três
// em produção. Um teste que qualificasse o schema estaria exercitando um
// caminho que nenhum serviço percorre.
//
// E a FRONTEIRA aparece aqui também: `ehr_app` não lê `pharmacy.saga_log`. O
// `42501` é o mesmo da §7.3, e é por isso que reconstruir uma saga
// coreografada custa duas conexões.
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import { connectAs, databaseFor, localEnvironment, poolAs, resetToSeed } from '@hospital/persistence'
import { CountingClock } from '@hospital/messaging'
import {
  completedSteps,
  conclusionOf,
  countStepFailures,
  failedCompensations,
  readSagaLog,
  recordSagaStep,
  SAGA_OUTCOMES,
} from './saga-log.ts'

const environment = localEnvironment()
const clock = CountingClock.from('2026-03-01T09:00:00.000Z')

/**
 * Um `Kysely` por role — pelas MESMAS funções que cada serviço usa, de modo
 * que toda conexão aberta aqui passe pela asserção de identidade de
 * `packages/persistence` (current_user, session_user e `rolsuper`). Um teste
 * de permissão rodando como superusuário nunca fica vermelho, e é por isso que
 * nem este arquivo abre pool à mão.
 */
function databaseAs(role: 'ehr_app' | 'pharmacy_app' | 'saga_app'): Kysely<Record<string, never>> {
  return databaseFor<Record<string, never>>(role, poolAs(role, environment), environment)
}

const ROLES = ['ehr_app', 'pharmacy_app', 'saga_app'] as const

afterAll(async () => {
  await resetToSeed(environment)
})

beforeEach(async () => {
  await resetToSeed(environment)
})

describe('the same writer works in all three schemas, with no qualified name', () => {
  for (const role of ROLES) {
    it(`writes and reads back an ordered fragment as ${role}`, async () => {
      const database = databaseAs(role)
      try {
        await recordSagaStep(database, clock, {
          sagaId: 'SAGA-00009',
          variant: 'choreography',
          step: 'ReserveStock',
          kind: 'forward',
          attempt: 1,
          outcome: 'started',
        })
        await recordSagaStep(database, clock, {
          sagaId: 'SAGA-00009',
          variant: 'choreography',
          step: 'ReserveStock',
          kind: 'forward',
          attempt: 1,
          outcome: 'completed',
        })
        const entries = await readSagaLog(database, 'SAGA-00009')
        expect(entries.map((entry) => entry.outcome)).toEqual(['started', 'completed'])
        expect(completedSteps(entries)).toEqual(['ReserveStock'])
        // Nenhum instante entra em asserção: a ordem vem da sequência de
        // gravação, que é o que o log promete.
        expect(entries[0]?.sequence).toBeLessThan(entries[1]?.sequence ?? 0)
      } finally {
        await database.destroy()
      }
    })
  }
})

describe('the fragment of one service is not reachable from another', () => {
  it('refuses a cross-schema read with 42501, as the §7.3 evidence demands', async () => {
    const pharmacy = databaseAs('pharmacy_app')
    try {
      await recordSagaStep(pharmacy, clock, {
        sagaId: 'SAGA-00009',
        variant: 'choreography',
        step: 'ConfirmDispensation',
        kind: 'forward',
        attempt: 1,
        outcome: 'completed',
      })
    } finally {
      await pharmacy.destroy()
    }

    const ehr = await connectAs('ehr_app', environment)
    try {
      const denied = await ehr
        .query('SELECT step FROM pharmacy.saga_log')
        .then(() => null)
        .catch((error: unknown) => error)
      expect((denied as { code?: string }).code).toBe('42501')
    } finally {
      await ehr.end()
    }
  })
})

describe('the readers answer the three questions a stuck saga raises', () => {
  it('counts the failures of one step, which is where the next attempt number comes from', async () => {
    const database = databaseAs('saga_app')
    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        await recordSagaStep(database, clock, {
          sagaId: 'SAGA-O-00009',
          variant: 'orchestration',
          step: 'ConfirmDispensation',
          kind: 'forward',
          attempt,
          outcome: 'failed',
          detail: 'injected',
        })
      }
      await recordSagaStep(database, clock, {
        sagaId: 'SAGA-O-00009',
        variant: 'orchestration',
        step: 'ReserveStock',
        kind: 'forward',
        attempt: 1,
        outcome: 'failed',
        detail: 'other step',
      })
      expect(await countStepFailures(database, 'SAGA-O-00009', 'ConfirmDispensation')).toBe(2)
      expect(await countStepFailures(database, 'SAGA-O-00009', 'ReserveStock')).toBe(1)
      expect(await countStepFailures(database, 'SAGA-O-00008', 'ConfirmDispensation')).toBe(0)
    } finally {
      await database.destroy()
    }
  })

  it('reads the conclusion, and reads its absence as a saga that never concluded', async () => {
    const database = databaseAs('saga_app')
    try {
      expect(conclusionOf(await readSagaLog(database, 'SAGA-O-00009'))).toBeNull()
      await recordSagaStep(database, clock, {
        sagaId: 'SAGA-O-00009',
        variant: 'orchestration',
        step: 'MarkPrescriptionUnfulfilled',
        kind: 'compensation',
        attempt: 1,
        outcome: 'concluded',
        detail: 'compensated',
      })
      expect(conclusionOf(await readSagaLog(database, 'SAGA-O-00009'))).toBe('compensated')
    } finally {
      await database.destroy()
    }
  })

  it('names the compensation that got stuck', async () => {
    const database = databaseAs('saga_app')
    try {
      await recordSagaStep(database, clock, {
        sagaId: 'SAGA-O-00009',
        variant: 'orchestration',
        step: 'ReleaseReservation',
        kind: 'compensation',
        attempt: 3,
        outcome: 'compensation_failed',
        detail: 'injected',
      })
      const entries = await readSagaLog(database, 'SAGA-O-00009')
      expect(failedCompensations(entries)).toEqual(['ReleaseReservation'])
      expect(conclusionOf(entries)).toBeNull()
    } finally {
      await database.destroy()
    }
  })
})

describe('the database refuses what the type system cannot', () => {
  it('declares the same outcomes the CHECK constraint allows', async () => {
    const database = databaseAs('saga_app')
    try {
      for (const outcome of SAGA_OUTCOMES) {
        await recordSagaStep(database, clock, {
          sagaId: 'SAGA-O-00009',
          variant: 'orchestration',
          step: 'ReserveStock',
          kind: 'forward',
          attempt: 1,
          outcome,
        })
      }
      expect(await readSagaLog(database, 'SAGA-O-00009')).toHaveLength(SAGA_OUTCOMES.length)
    } finally {
      await database.destroy()
    }
  })

  it('CONSTRUCTED FAILURE: an outcome the constraint does not know is refused by the database', async () => {
    const database = databaseAs('saga_app')
    try {
      await expect(
        recordSagaStep(database, clock, {
          sagaId: 'SAGA-O-00009',
          variant: 'orchestration',
          step: 'ReserveStock',
          kind: 'forward',
          attempt: 1,
          outcome: 'half-done' as never,
        }),
      ).rejects.toThrow(/saga_log_outcome_check|violates check constraint/)
    } finally {
      await database.destroy()
    }
  })

  it('refuses an attempt number that is not an attempt, before the database has to', async () => {
    const database = databaseAs('saga_app')
    try {
      await expect(
        recordSagaStep(database, clock, {
          sagaId: 'SAGA-O-00009',
          variant: 'orchestration',
          step: 'ReserveStock',
          kind: 'forward',
          attempt: 0,
          outcome: 'started',
        }),
      ).rejects.toThrow(/is not an attempt number/)
    } finally {
      await database.destroy()
    }
  })
})
